// Setting the assistant up: what answers at an address (Ollama, an
// OpenAI-compatible service, Anthropic), which model services answer on
// this machine, what this machine has to run a model on, and how big a
// model is before Ollama fetches it. For config_edit only (app.ts).
//
// A probe asks the address typed, and only fixed paths of it: Ollama's
// /api/tags and /api/version, /v1/models, and nothing else. A key goes only
// where keyMayGo says it may. The look around this machine asks 127.0.0.1
// on the usual ports of Ollama, LM Studio, llama.cpp and vLLM.

import { execFile } from 'node:child_process'
import { access, constants, readFile, readdir } from 'node:fs/promises'
import { arch, cpus, homedir, platform as osPlatform, totalmem } from 'node:os'
import { delimiter, join } from 'node:path'
import type { FoundService, Hardware, ModelSize, ProbeAnswer, SetupHint } from '@nuthatch/api'
import { checkUrl, keyMayGo } from './models.ts'
import { Refused } from './policy.ts'

type Fetch = typeof fetch

/** How long one request of a probe may take. */
const WAIT = 4_000
/** How long a port of this machine may take: it answers at once, or not at all. */
const LOCAL_WAIT = 1_500
/** Ollama's port, tried where an address names none. */
const OLLAMA_PORT = 11434
/** The usual ports of model services on this machine: Ollama, LM Studio, llama.cpp, vLLM. */
export const LOCAL_PORTS = [11434, 1234, 8080, 8000]

/** The addresses an address typed may mean, the one typed first. */
export function candidates(typed: string): string[] {
  const text = typed.trim()
  if (text === '' || text.length > 300 || /\s|[<>]/.test(text)) throw new Refused('the address is a URL or a host name, such as 127.0.0.1:11434')
  const out: string[] = []
  const add = (u: string) => {
    try {
      const url = checkUrl(u, 'ollama')
      if (!out.includes(url)) out.push(url)
    } catch {
      // Not a URL in this form: the others may be.
    }
  }
  if (/^https?:\/\//i.test(text)) {
    add(text)
    const url = new URL(text)
    if (url.protocol === 'http:' && url.port === '' && (url.pathname === '/' || url.pathname === '')) add(`http://${url.host}:${OLLAMA_PORT}`)
  } else if (/:\d+(\/|$)/.test(text)) {
    add(`http://${text}`)
    add(`https://${text}`)
  } else {
    add(`http://${text}`)
    add(`https://${text}`)
    add(`http://${text.replace(/\/.*$/, '')}:${OLLAMA_PORT}`)
  }
  if (out.length === 0) throw new Refused('the address is a URL or a host name, such as 127.0.0.1:11434')
  return out
}

/** Whether an address is this machine. */
export function isLocal(address: string): boolean {
  const host = new URL(address).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
}

const portOf = (address: string) => {
  const url = new URL(address)
  return url.port !== '' ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
}

type Problem = 'refused' | 'timeout' | 'unknown-host' | 'tls' | 'not-a-model-service'
type Tried = { found: FoundService } | { problem: Problem; detail: string; address: string }

/** Why a request got no answer. */
function why(err: unknown): { problem: Problem; detail: string } {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } }
  const code = e.cause?.code ?? ''
  if (e.name === 'TimeoutError' || e.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT') return { problem: 'timeout', detail: 'no answer in time' }
  if (code === 'ECONNREFUSED') return { problem: 'refused', detail: 'connection refused' }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { problem: 'unknown-host', detail: 'no such host' }
  if (/CERT|SSL|TLS|EPROTO/i.test(code) || /certificate|ssl|tls/i.test(e.cause?.message ?? '')) return { problem: 'tls', detail: e.cause?.message ?? 'TLS failed' }
  if (code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return { problem: 'timeout', detail: code }
  return { problem: 'not-a-model-service', detail: e.cause?.message ?? e.message ?? String(err) }
}

/** What answers at one address. */
export async function probeOne(address: string, key: string, fetcher: Fetch = fetch, wait = WAIT): Promise<Tried> {
  const v1 = address.endsWith('/v1')
  const root = v1 ? address.slice(0, -3) : address
  const openai = v1 ? address : `${address}/v1`
  const keyed = key !== '' && keyMayGo(address)
  const get = (url: string, headers: Record<string, string> = {}) => fetcher(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(wait) })
  const json = async (res: Response): Promise<unknown> => {
    try {
      return await res.json()
    } catch {
      return undefined
    }
  }
  try {
    const tags = await get(`${root}/api/tags`, keyed ? { Authorization: `Bearer ${key}` } : {})
    if (tags.ok) {
      const body = (await json(tags)) as { models?: unknown } | undefined
      if (Array.isArray(body?.models)) {
        let version: string | undefined
        try {
          const v = (await json(await get(`${root}/api/version`))) as { version?: unknown } | undefined
          if (typeof v?.version === 'string' && v.version.length < 40) version = v.version
        } catch {
          // Without its version, still Ollama.
        }
        return { found: { service: 'ollama', url: root, ...(version ? { version } : {}), models: body.models.length } }
      }
    } else {
      await tags.body?.cancel()
    }
    const models = await get(`${openai}/models`, keyed ? { Authorization: `Bearer ${key}`, 'x-api-key': key, 'anthropic-version': '2023-06-01' } : {})
    const text = await models.text()
    const anthropic = /x-api-key|authentication_error|anthropic/i.test(text) || /(^|\.)anthropic\.com$/i.test(new URL(address).hostname)
    if (models.status === 401 || models.status === 403) {
      return { found: anthropic ? { service: 'anthropic', url: root, needs_key: true } : { service: 'openai', url: openai, needs_key: true } }
    }
    if (models.ok) {
      let body: { data?: { type?: unknown }[] } | undefined
      try {
        body = JSON.parse(text) as typeof body
      } catch {
        body = undefined
      }
      if (Array.isArray(body?.data)) {
        const isAnthropic = anthropic || body.data.some((m) => m?.type === 'model')
        return { found: isAnthropic ? { service: 'anthropic', url: root, models: body.data.length } : { service: 'openai', url: openai, models: body.data.length } }
      }
    }
    return { problem: 'not-a-model-service', detail: `${address} answers, but not as Ollama or an OpenAI-compatible service (HTTP ${models.status})`, address }
  } catch (err) {
    return { ...why(err), address }
  }
}

/** The order in which a problem says most, when no address answered. */
const TELLS: Problem[] = ['not-a-model-service', 'tls', 'refused', 'timeout', 'unknown-host']

export interface ProbeDeps {
  fetcher?: Fetch
  platform?: string
  installed?: () => Promise<boolean>
  wait?: number
}

/** What answers at an address typed, or what to do when nothing does. */
export async function probe(typed: string, key: string, deps: ProbeDeps = {}): Promise<ProbeAnswer> {
  const platform = deps.platform ?? osPlatform()
  const tried = await Promise.all(candidates(typed).map((address) => probeOne(address, key, deps.fetcher, deps.wait)))
  const found = tried.find((t): t is { found: FoundService } => 'found' in t)
  if (found) {
    const f = found.found
    if (f.needs_key) {
      const detail = key === '' ? 'it needs a key' : keyMayGo(f.url) ? 'the key was refused' : 'a key is sent only over https, or to this machine or the tailnet'
      return { found: f, hint: 'needs-key', detail, platform }
    }
    return { found: f, ...(f.service === 'ollama' && f.models === 0 ? { hint: 'no-models' as SetupHint } : {}), platform }
  }
  const failed = tried.filter((t): t is { problem: Problem; detail: string; address: string } => 'problem' in t)
  const worst = [...failed].sort((a, b) => TELLS.indexOf(a.problem) - TELLS.indexOf(b.problem))[0]
  if (!worst) return { hint: 'not-a-model-service', platform }
  const port = portOf(worst.address)
  let hint: SetupHint
  if (worst.problem === 'refused') {
    if (isLocal(worst.address)) hint = (await (deps.installed ?? ollamaInstalled)()) ? 'start-ollama' : 'install-ollama'
    else hint = 'listen-remote'
  } else if (worst.problem === 'timeout') hint = 'firewall'
  else hint = worst.problem
  return { hint, port, detail: worst.detail, platform }
}

/** The model services that answer on this machine's usual ports. */
export async function localServices(fetcher: Fetch = fetch, ports = LOCAL_PORTS): Promise<FoundService[]> {
  const tried = await Promise.all(ports.map((port) => probeOne(`http://127.0.0.1:${port}`, '', fetcher, LOCAL_WAIT)))
  return tried.flatMap((t) => ('found' in t ? [t.found] : []))
}

/** Whether Ollama is installed here: its program in the PATH or the usual places. */
export async function ollamaInstalled(path = process.env.PATH ?? ''): Promise<boolean> {
  const dirs = [...path.split(delimiter).filter(Boolean), '/usr/local/bin', '/usr/bin', '/opt/homebrew/bin', join(homedir(), '.local/bin')]
  const name = osPlatform() === 'win32' ? 'ollama.exe' : 'ollama'
  for (const dir of dirs) {
    try {
      await access(join(dir, name), constants.X_OK)
      return true
    } catch {
      // Not there.
    }
  }
  return false
}

type Run = (file: string, args: string[]) => Promise<string>
const run: Run = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 4_000, maxBuffer: 64 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
  })

const gb = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10

/** The GPUs, memory and processors of this machine, as far as they can be read. */
export async function hardware(exec: Run = run, read: (path: string) => Promise<string> = (p) => readFile(p, 'utf8')): Promise<Hardware> {
  const gpus: Hardware['gpus'] = []
  try {
    const out = await exec('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'])
    for (const line of out.split('\n')) {
      const [name, total, free] = line.split(',').map((s) => s.trim())
      if (name && Number(total) > 0) gpus.push({ name, total_gb: Math.round(Number(total) / 102.4) / 10, ...(Number.isFinite(Number(free)) && free !== '' ? { free_gb: Math.round(Number(free) / 102.4) / 10 } : {}) })
    }
  } catch {
    // No NVIDIA GPU, or no driver.
  }
  if (gpus.length === 0) {
    try {
      for (const card of (await readdir('/sys/class/drm')).filter((c) => /^card\d+$/.test(c))) {
        try {
          const total = Number(await read(`/sys/class/drm/${card}/device/mem_info_vram_total`))
          const used = Number(await read(`/sys/class/drm/${card}/device/mem_info_vram_used`).catch(() => 'x'))
          if (total > 1024 ** 3) gpus.push({ name: 'AMD', total_gb: gb(total), ...(Number.isFinite(used) ? { free_gb: gb(total - used) } : {}) })
        } catch {
          // Not an AMD card with its own memory.
        }
      }
    } catch {
      // No /sys/class/drm: not Linux.
    }
  }
  const ram = totalmem()
  // Apple's chips share memory with the GPU: about this much of it is the GPU's.
  if (gpus.length === 0 && osPlatform() === 'darwin' && arch() === 'arm64') gpus.push({ name: 'Apple', total_gb: gb(ram * 0.65) })
  return { gpus, ram_gb: gb(ram), cpus: cpus().length }
}

/** About the GPU memory a model needs from its download: the file, a quarter more for its context, and a gigabyte. */
export const needs = (bytes: number) => Math.ceil((bytes / 1e9) * 1.25 + 1)

/** Whether a model of this need fits the GPUs: fits; busy (fits, but other programs hold the memory now); spills (runs partly on the CPU, slower). */
export function fit(gpu_gb: number, hw: Hardware): ModelSize['fit'] {
  const total = hw.gpus.reduce((n, g) => n + g.total_gb, 0)
  if (gpu_gb > total) return 'spills'
  const free = hw.gpus.every((g) => g.free_gb !== undefined) ? hw.gpus.reduce((n, g) => n + (g.free_gb ?? 0), 0) : total
  return gpu_gb <= free ? 'fits' : 'busy'
}

const NAME = /^(?:([a-z0-9][a-z0-9._-]{0,63})\/)?([a-z0-9][a-z0-9._-]{0,127})(?::([A-Za-z0-9][A-Za-z0-9._-]{0,127}))?$/

/** A model's download size, from Ollama's registry (models of other registries: unknown). */
export async function modelSize(name: string, fetcher: Fetch = fetch): Promise<number | undefined> {
  const m = NAME.exec(name.trim())
  if (!m) return undefined
  const [, space = 'library', model, tag = 'latest'] = m
  try {
    const res = await fetcher(`https://registry.ollama.ai/v2/${space}/${model}/manifests/${tag}`, {
      headers: { Accept: 'application/vnd.docker.distribution.manifest.v2+json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(6_000),
    })
    if (!res.ok) return undefined
    const body = (await res.json()) as { layers?: { size?: unknown }[]; config?: { size?: unknown } }
    if (!Array.isArray(body.layers)) return undefined
    const sizes = [...body.layers.map((l) => l?.size), body.config?.size].filter((s): s is number => typeof s === 'number' && s >= 0)
    return sizes.reduce((a, b) => a + b, 0)
  } catch {
    return undefined
  }
}
