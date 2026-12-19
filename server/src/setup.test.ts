import { describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { Assistant } from './assistant.ts'
import { Limiter } from './auth.ts'
import type { Backend } from './backend.ts'
import { Events } from './events.ts'
import { RolesConfig } from './policy.ts'
import { anthropicModel } from './models.ts'
import { candidates, fit, hardware, modelSize, needs, probe } from './setup.ts'
import { Store } from './store.ts'

type Answer = { status?: number; json?: unknown; text?: string } | Error
/** A fetch that answers from a table of URLs; what is not there is a 404. */
function site(table: Record<string, Answer>) {
  const asked: { url: string; headers: Record<string, string> }[] = []
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    asked.push({ url, headers: (init?.headers ?? {}) as Record<string, string> })
    const a = table[url]
    if (a instanceof Error) throw a
    const body = a === undefined ? 'not found' : a.text ?? JSON.stringify(a.json ?? {})
    return new Response(body, { status: a?.status ?? (a === undefined ? 404 : 200) })
  }) as typeof fetch
  return { fetcher, asked }
}
const failing = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } })
const timedOut = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' })

describe('setting the assistant up', () => {
  it('tries what an address may mean, the one typed first', () => {
    expect(candidates('gpu-box')).toEqual(['http://gpu-box', 'https://gpu-box', 'http://gpu-box:11434'])
    expect(candidates('192.0.2.5:1234')).toEqual(['http://192.0.2.5:1234', 'https://192.0.2.5:1234'])
    expect(candidates('http://gpu-box')).toEqual(['http://gpu-box', 'http://gpu-box:11434'])
    expect(candidates('https://api.example.com/v1')).toEqual(['https://api.example.com/v1'])
    expect(() => candidates('two words')).toThrow()
    expect(() => candidates('')).toThrow()
  })

  it('knows Ollama, an OpenAI-compatible service and Anthropic by how they answer', async () => {
    const ollama = site({ 'http://127.0.0.1:11434/api/tags': { json: { models: [{ name: 'a' }, { name: 'b' }] } }, 'http://127.0.0.1:11434/api/version': { json: { version: '0.40.19' } } })
    expect(await probe('http://127.0.0.1:11434', '', { fetcher: ollama.fetcher, platform: 'linux' })).toEqual({ found: { service: 'ollama', url: 'http://127.0.0.1:11434', version: '0.40.19', models: 2 }, platform: 'linux' })

    const studio = site({ 'http://127.0.0.1:1234/v1/models': { json: { data: [{ id: 'm' }] } } })
    expect((await probe('127.0.0.1:1234', '', { fetcher: studio.fetcher })).found).toEqual({ service: 'openai', url: 'http://127.0.0.1:1234/v1', models: 1 })
    // Typed with /v1: the same.
    expect((await probe('http://127.0.0.1:1234/v1', '', { fetcher: studio.fetcher })).found).toEqual({ service: 'openai', url: 'http://127.0.0.1:1234/v1', models: 1 })

    const gated = site({ 'https://llm.example.com/v1/models': { status: 401, text: '{"error":"no key"}' } })
    expect(await probe('https://llm.example.com', '', { fetcher: gated.fetcher, platform: 'linux' })).toEqual({ found: { service: 'openai', url: 'https://llm.example.com/v1', needs_key: true }, hint: 'needs-key', detail: 'it needs a key', platform: 'linux' })
    expect((await probe('https://llm.example.com', 'test-key-not-real-0123456789', { fetcher: gated.fetcher })).detail).toBe('the key was refused')

    const claude = site({ 'https://api.anthropic.com/v1/models': { status: 401, text: '{"type":"error","error":{"type":"authentication_error","message":"x-api-key header is required"}}' } })
    expect((await probe('https://api.anthropic.com', '', { fetcher: claude.fetcher })).found).toEqual({ service: 'anthropic', url: 'https://api.anthropic.com', needs_key: true })

    const empty = site({ 'http://127.0.0.1:11434/api/tags': { json: { models: [] } } })
    expect((await probe('http://127.0.0.1:11434', '', { fetcher: empty.fetcher })).hint).toBe('no-models')
  })

  it('sends a key only where it may go', async () => {
    const lan = site({ 'http://192.0.2.5:8000/v1/models': { json: { data: [] } } })
    await probe('http://192.0.2.5:8000', 'test-key-not-real-0123456789', { fetcher: lan.fetcher })
    expect(lan.asked.every((a) => !('Authorization' in a.headers))).toBe(true)
    const tls = site({ 'https://llm.example.com/v1/models': { json: { data: [] } } })
    await probe('https://llm.example.com', 'test-key-not-real-0123456789', { fetcher: tls.fetcher })
    expect(tls.asked.find((a) => a.url.endsWith('/v1/models'))?.headers.Authorization).toBe('Bearer test-key-not-real-0123456789')
  })

  it('says what to do when nothing answers', async () => {
    const refused = site({ 'http://127.0.0.1:11434/api/tags': failing('ECONNREFUSED') })
    const local = (installed: boolean) => probe('http://127.0.0.1:11434', '', { fetcher: refused.fetcher, platform: 'darwin', installed: async () => installed })
    expect(await local(false)).toEqual({ hint: 'install-ollama', port: 11434, detail: 'connection refused', platform: 'darwin' })
    expect((await local(true)).hint).toBe('start-ollama')

    const remote = site({ 'http://192.0.2.5:11434/api/tags': failing('ECONNREFUSED') })
    expect(await probe('http://192.0.2.5:11434', '', { fetcher: remote.fetcher, platform: 'linux' })).toMatchObject({ hint: 'listen-remote', port: 11434 })
    const slow = site({ 'http://192.0.2.5:11434/api/tags': timedOut() })
    expect((await probe('http://192.0.2.5:11434', '', { fetcher: slow.fetcher })).hint).toBe('firewall')
    const nowhere = site({ 'http://nowhere.example:11434/api/tags': failing('ENOTFOUND') })
    expect((await probe('http://nowhere.example:11434', '', { fetcher: nowhere.fetcher })).hint).toBe('unknown-host')
    // Something answers, but not as a model service: that says the most.
    const web = site({ 'http://gpu-box/api/tags': { status: 404 }, 'https://gpu-box/api/tags': failing('ECONNREFUSED'), 'http://gpu-box:11434/api/tags': failing('ECONNREFUSED') })
    expect(await probe('gpu-box', '', { fetcher: web.fetcher })).toMatchObject({ hint: 'not-a-model-service', port: 80 })
  })

  it('reads the GPUs, and says whether a model fits them', async () => {
    const hw = await hardware(async () => 'Quadro P4000, 8192, 1253\n', async () => {
      throw new Error('no such file')
    })
    expect(hw.gpus).toEqual([{ name: 'Quadro P4000', total_gb: 8, free_gb: 1.2 }])
    expect(hw.cpus).toBeGreaterThan(0)
    expect(fit(5, hw)).toBe('busy')
    expect(fit(9, hw)).toBe('spills')
    expect(fit(5, { ...hw, gpus: [{ name: 'g', total_gb: 8, free_gb: 7.5 }] })).toBe('fits')
    expect(fit(1, { ...hw, gpus: [] })).toBe('spills')
    expect(needs(5.2e9)).toBe(8)
  })

  it('reads a model\'s size from Ollama\'s registry', async () => {
    const registry = site({ 'https://registry.ollama.ai/v2/library/qwen3/manifests/8b': { json: { config: { size: 500 }, layers: [{ size: 5_000_000_000 }, { size: 1000 }] } } })
    expect(await modelSize('qwen3:8b', registry.fetcher)).toBe(5_000_001_500)
    expect(await modelSize('qwen3:none', registry.fetcher)).toBeUndefined()
    expect(await modelSize('../etc', registry.fetcher)).toBeUndefined()
    expect(registry.asked).toHaveLength(2)
  })

  it('suggests only what fits this machine, and says when no rated model does well there', async () => {
    const assistant = new Assistant(new Store(':memory:'), { on: true, model: 'qwen3:8b', effort: 'medium', users: ['ann'] }, { anthropic: anthropicModel() })
    assistant.setSettings({ on: true, users: ['ann'], service: 'ollama', url: 'http://127.0.0.1:11434', model: 'qwen3:8b' })
    assistant.fetcher = site({ 'http://127.0.0.1:11434/api/tags': { json: { models: [] } } }).fetcher
    assistant.machine = async () => ({ gpus: [{ name: 'g', total_gb: 8, free_gb: 1 }], ram_gb: 32, cpus: 8 })
    const small = await assistant.offered({ service: 'ollama', url: 'http://127.0.0.1:11434' }, new AbortController().signal)
    expect(small.advice).toEqual({ gpu_gb: 8 })
    expect(small.suggested).toEqual([])
    assistant.machine = async () => ({ gpus: [{ name: 'g', total_gb: 24 }], ram_gb: 64, cpus: 16 })
    const big = await assistant.offered({ service: 'ollama', url: 'http://127.0.0.1:11434' }, new AbortController().signal)
    expect(big.advice?.best).toBe('ornith:9b')
    expect(big.suggested?.map((s) => s.name)).toContain('ornith:9b')
    // Ollama on another machine: its hardware is not known here.
    assistant.fetcher = site({ 'http://192.0.2.5:11434/api/tags': { json: { models: [] } } }).fetcher
    expect((await assistant.offered({ service: 'ollama', url: 'http://192.0.2.5:11434' }, new AbortController().signal)).advice).toBeUndefined()
  })

  it('probes for config_edit only, and keeps each probe in the audit log', async () => {
    const store = new Store(':memory:')
    const assistant = new Assistant(store, { on: true, model: 'qwen3:8b', effort: 'medium', users: ['ann', 'ops'] }, { anthropic: anthropicModel() })
    assistant.fetcher = site({ 'http://127.0.0.1:11434/api/tags': { json: { models: [{ name: 'qwen3:8b' }] } } }).fetcher
    assistant.machine = async () => ({ gpus: [], ram_gb: 16, cpus: 4 })
    const backend: Backend = { name: 'site', query: async (r) => (r.startsWith('GET contactgroups') ? [] : [[1]]), command: async () => undefined, enforcesAuth: async () => true }
    const app = buildApp({ backends: [backend], store, events: new Events([]), roles: new RolesConfig({ authorized_for_config_edit: ['ann'] }), limiter: new Limiter(), cookieSecure: false, assistant })
    const call = (method: string, path: string, user: string, body?: unknown) =>
      app.request(path, { method, headers: { Authorization: `Bearer ${store.newToken(user, 't').token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })

    expect((await call('POST', '/api/v1/assistant/probe', 'ops', { address: '127.0.0.1:11434' })).status).toBe(403)
    expect((await call('GET', '/api/v1/assistant/setup', 'ops')).status).toBe(403)
    const probed = await call('POST', '/api/v1/assistant/probe', 'ann', { address: '127.0.0.1:11434' })
    expect(probed.status).toBe(200)
    expect(((await probed.json()) as { found?: unknown }).found).toEqual({ service: 'ollama', url: 'http://127.0.0.1:11434', models: 1 })
    expect(store.auditTail(5).find((row) => row.action === 'assistant probe')?.detail).toBe('127.0.0.1:11434: ollama at http://127.0.0.1:11434')
    expect((await call('POST', '/api/v1/assistant/probe', 'ann', { address: 'two words' })).status).toBe(400)
    const setup = (await (await call('GET', '/api/v1/assistant/setup', 'ann')).json()) as { local: unknown[]; hardware: unknown }
    expect(setup.local).toEqual([{ service: 'ollama', url: 'http://127.0.0.1:11434', models: 1 }])
    expect(setup.hardware).toEqual({ gpus: [], ram_gb: 16, cpus: 4 })
  })
})
