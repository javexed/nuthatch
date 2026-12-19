import type { QueryAnswer } from '@nuthatch/api'
import { describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { Assistant, judgeCount, judgeHosts, type Reader, conversation, describe as describeTool, fit, propose, run } from './assistant.ts'
import { Refused } from './policy.ts'
import { type Send, type Streamed, anthropicModel } from './models.ts'
import { Limiter } from './auth.ts'
import type { Backend } from './backend.ts'
import { Events } from './events.ts'
import { RolesConfig } from './policy.ts'
import { Forbidden } from './query.ts'
import { Store } from './store.ts'

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown }

/** A model that answers from a script, and remembers what it was sent. */
function scripted(...replies: { content: Block[]; stop: string }[]): Send & { sent: { key: string; params: Record<string, unknown> }[] } {
  const sent: { key: string; params: Record<string, unknown> }[] = []
  const send = ((key: string, params: Parameters<Send>[1]) => {
    sent.push({ key, params: structuredClone(params) as unknown as Record<string, unknown> })
    const reply = replies.shift()
    if (!reply) throw new Error('the script ran out')
    const message = {
      id: 'msg',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: reply.content,
      stop_reason: reply.stop,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
    }
    const events = reply.content.flatMap((b, index) => (b.type === 'text' ? [{ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } }] : []))
    const streamed: Streamed = {
      async *[Symbol.asyncIterator]() {
        yield* events as never[]
      },
      finalMessage: async () => message as never,
    }
    return streamed
  }) as unknown as Send & { sent: typeof sent }
  send.sent = sent
  return send
}

const reader = (answer: Partial<QueryAnswer> = {}): Reader & { asked: Record<string, unknown>[] } => {
  const asked: Record<string, unknown>[] = []
  return {
    asked,
    query: async (sent) => {
      asked.push(sent)
      return { rows: [], total: null, errors: {}, ...answer }
    },
    graph: async () => ({ enabled: true, series: [{ label: 'load1', unit: '', points: [[1, 0.5], [2, 1.5]] }] }),
  }
}

async function all<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = []
  for await (const x of gen) out.push(x)
  return out
}

describe('the assistant', () => {
  it('takes a conversation that alternates and ends with the user, and adds the page and the time', () => {
    const at = new Date('2026-11-17T10:00:00Z')
    const messages = conversation([{ role: 'user', text: 'why?' }], { backend: 'site', host: 'web1', service: 'http' }, at)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toEqual({
      role: 'user',
      text: ['The page open is the service "http" on host "web1" (backend site). Now: 2026-11-17T10:00:00.000Z (1794909600).', 'why?'],
    })
    expect(() => conversation([], undefined)).toThrow()
    expect(() => conversation([{ role: 'assistant', text: 'hi' }], undefined)).toThrow()
    expect(() => conversation([{ role: 'user', text: 'a' }, { role: 'user', text: 'b' }], undefined)).toThrow()
    expect(() => conversation([{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }], undefined)).toThrow()
    expect(() => conversation([{ role: 'user', text: ' ' }], undefined)).toThrow()
    expect(() => conversation([{ role: 'user', text: 'a' }], { backend: 'site', host: 'web1\nFilter: x' })).toThrow()
  })

  it('runs its tools through the reader, and gives refusals back as errors', async () => {
    const r = reader({ rows: [{ name: 'web1', state: 1, backend: 'site' }] })
    const ok = await run('t1', 'livestatus_query', { table: 'hosts', columns: ['name', 'state'], filters: ['Filter: state > 0'] }, r)
    expect(ok.error).toBe(false)
    expect(JSON.parse(ok.content as string)).toEqual({ rows: [{ name: 'web1', state: 1, backend: 'site' }] })
    expect(r.asked[0]).toEqual({ table: 'hosts', columns: ['name', 'state'], headers: ['Filter: state > 0'], sort: [], limit: 50 })

    expect((await run('t2', 'livestatus_query', { table: 'hosts', columns: ['name'], limit: 1000 }, r)).error).toBe(true)
    expect((await run('t3', 'livestatus_query', { table: 'hosts', columns: [] }, r)).error).toBe(true)
    expect((await run('t4', 'no_such_tool', {}, r)).error).toBe(true)
    const denied: Reader = { ...r, query: async () => Promise.reject(new Forbidden('the table status needs the role system_information')) }
    const refused = await run('t5', 'livestatus_query', { table: 'status', columns: ['program_version'] }, denied)
    expect(refused).toMatchObject({ error: true, content: 'the table status needs the role system_information' })

    const graph = await run('t6', 'perf_history', { backend: 'site', host: 'web1', hours: 6 }, r)
    expect(JSON.parse(graph.content as string)).toEqual([{ label: 'load1', unit: '', points_kept: 2, min: 0.5, max: 1.5, latest: 1.5, points: [[1, 0.5], [2, 1.5]] }])
    expect((await run('t7', 'perf_history', { backend: 'site', host: 'web1', hours: 1000 }, r)).error).toBe(true)
  })

  it('cuts long answers to size', () => {
    const rows = Array.from({ length: 100 }, (_, n) => ({ name: `host${n}`, plugin_output: 'x'.repeat(2000), backend: 'site' }))
    const text = fit({ rows, total: null, errors: {} })
    expect(text.length).toBeLessThanOrEqual(24_000)
    const parsed = JSON.parse(text) as { rows: { plugin_output: string }[]; dropped: number }
    expect(parsed.rows[0]?.plugin_output.length).toBe(1501)
    expect(parsed.dropped).toBeGreaterThan(0)
    expect(describeTool('livestatus_query', { table: 'services', filters: ['Filter: state > 0', 'Filter: host_name = web1'] })).toBe('services: state > 0, host_name = web1')
  })

  it('asks, looks, and answers, one answer at a time per user', async () => {
    const store = new Store(':memory:')
    const send = scripted(
      { content: [{ type: 'text', text: 'Looking. ' }, { type: 'tool_use', id: 'u1', name: 'livestatus_query', input: { table: 'services', columns: ['description', 'state'] } }], stop: 'tool_use' },
      { content: [{ type: 'text', text: 'http is critical.' }], stop: 'end_turn' },
    )
    const assistant = new Assistant(store, { on: true, model: 'claude-opus-5-5', effort: 'medium', users: ['ann'] }, { anthropic: anthropicModel(send) })
    expect(assistant.allows('ann')).toBe(true)
    expect(assistant.allows('bob')).toBe(false)
    const noKey = await all(assistant.answer('ann', [{ role: 'user', text: 'what is wrong?' }], undefined, reader(), new AbortController().signal, () => undefined))
    expect(noKey).toEqual([{ kind: 'error', error: 'no API key is set' }])

    expect(() => assistant.setKey('short')).toThrow()
    assistant.setKey('test-key-not-real-0123456789')
    expect(assistant.hasKey()).toBe(true)
    let spent: number[] = []
    const r = reader({ rows: [{ description: 'http', state: 2, backend: 'site' }] })
    const said = await all(assistant.answer('ann', [{ role: 'user', text: 'what is wrong?' }], undefined, r, new AbortController().signal, (...n) => (spent = n)))
    expect(said).toEqual([
      { kind: 'text', text: 'Looking. ' },
      { kind: 'tool', text: 'services' },
      { kind: 'text', text: 'http is critical.' },
      { kind: 'done', steps: 2 },
    ])
    expect(spent).toEqual([2, 220, 10])
    expect(send.sent[0]?.key).toBe('test-key-not-real-0123456789')
    expect(send.sent[0]?.params).toMatchObject({ model: 'claude-opus-5-5', output_config: { effort: 'medium' }, fallbacks: 'default' })
    // The second request carries the tool's answer.
    const second = send.sent[1]?.params.messages as { role: string; content: unknown }[]
    expect(second[2]).toEqual({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: JSON.stringify({ rows: [{ description: 'http', state: 2, backend: 'site' }] }) }] })

    assistant.setKey('')
    expect(assistant.hasKey()).toBe(false)

    // A model without the server-side fallback is not asked for it.
    const haiku = scripted({ content: [{ type: 'text', text: 'ok' }], stop: 'end_turn' })
    const small = new Assistant(store, { on: true, model: 'claude-haiku-5-5', effort: 'low', users: ['*'] }, { anthropic: anthropicModel(haiku) })
    small.setKey('test-key-not-real-0123456789')
    await all(small.answer('ann', [{ role: 'user', text: 'hi' }], undefined, reader(), new AbortController().signal, () => undefined))
    expect(haiku.sent[0]?.params.fallbacks).toBeUndefined()
    expect(haiku.sent[0]?.params.betas).toBeUndefined()
  })

  it('says when the model declines, and never runs a tool cut off at the limit', async () => {
    const store = new Store(':memory:')
    const send = scripted(
      { content: [], stop: 'refusal' },
      { content: [{ type: 'tool_use', id: 'u1', name: 'livestatus_query', input: { table: 'hosts' } }], stop: 'max_tokens' },
    )
    const assistant = new Assistant(store, { on: true, model: 'claude-opus-5-5', effort: 'medium', users: ['*'] }, { anthropic: anthropicModel(send) })
    assistant.setKey('test-key-not-real-0123456789')
    const r = reader()
    expect(await all(assistant.answer('ann', [{ role: 'user', text: 'a' }], undefined, r, new AbortController().signal, () => undefined))).toEqual([{ kind: 'error', error: 'the model declined to answer this' }])
    expect(await all(assistant.answer('ann', [{ role: 'user', text: 'a' }], undefined, r, new AbortController().signal, () => undefined))).toEqual([{ kind: 'error', error: 'the answer was cut off' }])
    expect(r.asked).toEqual([])
  })
})

describe('actions the assistant proposes', () => {
  const proposing = (refusal?: string): Reader & { proposed: unknown[] } => {
    const proposed: unknown[] = []
    return {
      ...reader(),
      proposed,
      propose: async (action) => {
        proposed.push(action)
        if (refusal !== undefined) throw new Refused(refusal)
      },
    }
  }

  it('checks what the model proposes before the reader is asked', async () => {
    const r = proposing()
    const ok = await propose('p1', { backend: 'site', action: 'acknowledge', targets: [{ host: 'db1', service: 'disk' }, { host: 'db1', service: 'disk' }, { host: 'db2' }], comment: '  slow disk,\n  replacement ordered ' }, r)
    expect(ok.result.error).toBe(false)
    expect(ok.action).toEqual({ backend: 'site', action: 'acknowledge', targets: [{ host: 'db1', service: 'disk' }, { host: 'db2' }], comment: 'slow disk, replacement ordered' })
    expect(r.proposed).toEqual([ok.action])

    const down = await propose('p2', { backend: 'site', action: 'downtime', targets: [{ host: 'web1' }], comment: 'patching', hours: 2 }, r)
    expect(down.action).toMatchObject({ action: 'downtime', hours: 2, comment: 'patching' })
    const again = await propose('p3', { backend: 'site', action: 'recheck', targets: [{ host: 'web1', service: '' }] }, r)
    expect(again.action).toEqual({ backend: 'site', action: 'recheck', targets: [{ host: 'web1' }] })

    const bad = [
      { backend: 'site', action: 'disable_checks', targets: [{ host: 'web1' }] },
      { backend: 'site', action: 'recheck', targets: [] },
      { backend: 'site', action: 'recheck', targets: Array.from({ length: 21 }, (_, n) => ({ host: `h${n}` })) },
      { backend: 'site', action: 'recheck', targets: [{ host: 'web1;x' }] },
      { backend: 'site', action: 'recheck', targets: [{ host: 'web1' }], comment: 'why' },
      { backend: 'site', action: 'acknowledge', targets: [{ host: 'web1' }] },
      { backend: 'site', action: 'acknowledge', targets: [{ host: 'web1' }], comment: '   ' },
      { backend: 'site', action: 'acknowledge', targets: [{ host: 'web1' }], comment: 'x'.repeat(501) },
      { backend: 'site', action: 'acknowledge', targets: [{ host: 'web1' }], comment: 'known', hours: 2 },
      { backend: 'site', action: 'downtime', targets: [{ host: 'web1' }], comment: 'patching' },
      { backend: 'site', action: 'downtime', targets: [{ host: 'web1' }], comment: 'patching', hours: 169 },
      { backend: 'site', action: 'downtime', targets: [{ host: 'web1' }], comment: 'patching', hours: 1.5 },
      { backend: 'site\nx', action: 'recheck', targets: [{ host: 'web1' }] },
    ]
    const before = r.proposed.length
    for (const input of bad) {
      const got = await propose('px', input, r)
      expect(got.result.error, JSON.stringify(input)).toBe(true)
      expect(got.action).toBeUndefined()
    }
    expect(r.proposed).toHaveLength(before)

    // As small models fill fields: null and '' for left out, hours as text.
    const loose = await propose('p6', { backend: 'site', action: 'recheck', targets: [{ host: 'web1', service: null }], comment: '', hours: null }, r)
    expect(loose.action).toEqual({ backend: 'site', action: 'recheck', targets: [{ host: 'web1' }] })
    const texted = await propose('p7', { backend: 'site', action: 'downtime', targets: [{ host: 'web1' }], comment: 'patching', hours: ' 3 ' }, r)
    expect(texted.action).toMatchObject({ hours: 3 })
    expect((await propose('p8', { backend: 'site', action: 'downtime', targets: [{ host: 'web1' }], comment: 'patching', hours: '3h' }, r)).result.error).toBe(true)

    const refused = await propose('p4', { backend: 'site', action: 'recheck', targets: [{ host: 'web1' }] }, proposing('this user is read-only'))
    expect(refused).toEqual({ result: { id: 'p4', name: 'propose_action', error: true, content: 'this user is read-only' } })
    expect((await propose('p5', { backend: 'site', action: 'recheck', targets: [{ host: 'web1' }] }, reader())).result.error).toBe(true)
  })

  it('is offered only where the user can apply it, and sends the card, not a tool line', async () => {
    const store = new Store(':memory:')
    const send = scripted(
      { content: [{ type: 'tool_use', id: 'u1', name: 'propose_action', input: { backend: 'site', action: 'recheck', targets: [{ host: 'web1' }] } }], stop: 'tool_use' },
      { content: [{ type: 'text', text: 'Proposed a recheck.' }], stop: 'end_turn' },
      { content: [{ type: 'text', text: 'It is on the page.' }], stop: 'end_turn' },
    )
    const assistant = new Assistant(store, { on: true, model: 'claude-opus-5-5', effort: 'medium', users: ['ann'] }, { anthropic: anthropicModel(send) })
    assistant.setKey('test-key-not-real-0123456789')
    const said = await all(assistant.answer('ann', [{ role: 'user', text: 'recheck web1' }], undefined, proposing(), new AbortController().signal, () => undefined))
    expect(said).toEqual([
      { kind: 'action', action: { backend: 'site', action: 'recheck', targets: [{ host: 'web1' }] } },
      { kind: 'text', text: 'Proposed a recheck.' },
      { kind: 'done', steps: 2 },
    ])
    const names = (n: number) => (send.sent[n]?.params.tools as { name: string }[]).map((t) => t.name)
    expect(names(0)).toContain('propose_action')
    expect(JSON.stringify(send.sent[0]?.params.system)).toContain('propose_action')

    // Without a way to apply it (the model test, MCP): not offered, and the
    // model is told it changes nothing.
    await all(assistant.answer('ann', [{ role: 'user', text: 'recheck web1' }], undefined, reader(), new AbortController().signal, () => undefined))
    expect(names(2)).not.toContain('propose_action')
    expect(JSON.stringify(send.sent[2]?.params.system)).toContain('You can read but change nothing')
  })

  it('proposes at most five cards in one answer', async () => {
    const store = new Store(':memory:')
    const call = (n: number) => ({ type: 'tool_use' as const, id: `u${n}`, name: 'propose_action', input: { backend: 'site', action: 'recheck', targets: [{ host: `web${n}` }] } })
    const send = scripted({ content: [1, 2, 3, 4, 5, 6].map(call), stop: 'tool_use' }, { content: [{ type: 'text', text: 'Done.' }], stop: 'end_turn' })
    const assistant = new Assistant(store, { on: true, model: 'claude-opus-5-5', effort: 'medium', users: ['ann'] }, { anthropic: anthropicModel(send) })
    assistant.setKey('test-key-not-real-0123456789')
    const said = await all(assistant.answer('ann', [{ role: 'user', text: 'recheck all' }], undefined, proposing(), new AbortController().signal, () => undefined))
    expect(said.filter((e) => e.kind === 'action')).toHaveLength(5)
    const results = (send.sent[1]?.params.messages as { content: { content: string; is_error?: boolean }[] }[])[2]?.content
    expect(results?.[5]).toMatchObject({ content: 'at most 5 proposals in one answer', is_error: true })
  })
})

describe('proposed actions over HTTP', () => {
  function site(send: Send) {
    const lines: string[] = []
    // ann: an admin. ops: a contact that may send commands. guest: one that
    // may not. viewer: may, but has the role read_only.
    const submits: Record<string, number> = { ann: 1, ops: 1, guest: 0, viewer: 1 }
    const backend: Backend = {
      name: 'site',
      query: async (request) => {
        if (request.startsWith('GET contactgroups')) return [['admins', ['ann']]]
        if (request.startsWith('GET contacts')) return [[submits[/Filter: name = (\S+)/.exec(request)?.[1] ?? ''] ?? 0]]
        if (request.includes('Stats:')) return [[1]]
        if (request.includes('= broken')) throw new Error('the engine is not answering')
        if (request.startsWith('GET services\nColumns: host_name description')) return request.includes('= web1') ? [['web1', 'http']] : []
        if (request.startsWith('GET hosts\nColumns: name')) return request.includes('= web1') ? [['web1']] : []
        return []
      },
      command: async (line) => {
        lines.push(line)
      },
      enforcesAuth: async () => true,
    }
    const store = new Store(':memory:')
    const assistant = new Assistant(store, { on: true, model: 'claude-opus-5-5', effort: 'medium', users: ['ann', 'ops', 'guest', 'viewer'] }, { anthropic: anthropicModel(send) })
    assistant.setKey('test-key-not-real-0123456789')
    const app = buildApp({
      backends: [backend],
      store,
      events: new Events([]),
      roles: new RolesConfig({ authorized_contactgroup_for_all_hosts: ['admins'], authorized_contactgroup_for_all_host_commands: ['admins'], authorized_for_read_only: ['viewer'] }),
      limiter: new Limiter(),
      cookieSecure: false,
      assistant,
    })
    const as = (user: string) => ({ Authorization: `Bearer ${store.newToken(user, 't').token}`, 'Content-Type': 'application/json' })
    const call = (method: string, path: string, user: string, body?: unknown) => app.request(path, { method, headers: as(user), body: body === undefined ? undefined : JSON.stringify(body) })
    return { lines, store, call }
  }
  const ack = (host: string, service: string) => ({
    content: [{ type: 'tool_use' as const, id: 'u1', name: 'propose_action', input: { backend: 'site', action: 'acknowledge', targets: [{ host, service }], comment: 'known' } }],
    stop: 'tool_use',
  })
  const end = { content: [{ type: 'text' as const, text: 'Proposed.' }], stop: 'end_turn' }
  const toolAnswer = (send: ReturnType<typeof scripted>) => (send.sent[1]?.params.messages as { content: { content: string; is_error?: boolean }[] }[])[2]?.content[0]

  it('shows a card the user may apply, and the command it sends says so in the audit log', async () => {
    const send = scripted(ack('web1', 'http'), end)
    const { call, lines, store } = site(send)
    const answer = await (await call('POST', '/api/v1/assistant', 'ops', { turns: [{ role: 'user', text: 'ack http' }] })).text()
    expect(answer).toContain('event: action')
    expect(answer).toContain('"targets":[{"host":"web1","service":"http"}]')
    expect(lines).toEqual([])
    // The card is in the audit log: what a mark of the browser's is matched to.
    expect(store.auditTail(5).find((row) => row.action === 'assistant proposed')?.detail).toBe('acknowledge web1/http: known')

    const applied = await call('POST', '/api/v1/command', 'ops', { backend: 'site', command: 'ACKNOWLEDGE_SVC_PROBLEM', args: ['web1', 'http', '2', '1', '0', '-', 'known'], via: 'assistant' })
    expect(applied.status).toBe(200)
    expect(lines).toHaveLength(1)
    expect(store.auditTail(5).find((row) => row.action === 'command')?.detail).toMatch(/^\[\d+\] ACKNOWLEDGE_SVC_PROBLEM;web1;http;2;1;0;ops;known \(proposed by the assistant\)$/)
    expect((await call('POST', '/api/v1/command', 'ops', { backend: 'site', command: 'SCHEDULE_FORCED_HOST_CHECK', args: ['web1', '1'], via: 'chat' })).status).toBe(400)
  })

  it('checks hosts and services of one card together', async () => {
    const both = scripted(
      {
        content: [{ type: 'tool_use' as const, id: 'u1', name: 'propose_action', input: { backend: 'site', action: 'downtime', targets: [{ host: 'web1' }, { host: 'web1', service: 'http' }, { host: 'web9' }, { host: 'web9', service: 'disk' }], comment: 'move', hours: 4 } }],
        stop: 'tool_use',
      },
      end,
    )
    await (await site(both).call('POST', '/api/v1/assistant', 'ann', { turns: [{ role: 'user', text: 'downtime' }] })).text()
    expect(toolAnswer(both)).toMatchObject({ is_error: true, content: 'not found on site, or not shown to this user: web9, web9 / disk' })
    const fine = scripted(
      {
        content: [{ type: 'tool_use' as const, id: 'u1', name: 'propose_action', input: { backend: 'site', action: 'downtime', targets: [{ host: 'web1' }, { host: 'web1', service: 'http' }], comment: 'move', hours: 4 } }],
        stop: 'tool_use',
      },
      end,
    )
    const { call, store } = site(fine)
    expect(await (await call('POST', '/api/v1/assistant', 'ann', { turns: [{ role: 'user', text: 'downtime' }] })).text()).toContain('event: action')
    expect(store.auditTail(5).find((row) => row.action === 'assistant proposed')?.detail).toBe('downtime web1, web1/http, 4 h: move')
  })

  it('shows no card for what the user may not send, or cannot see', async () => {
    const guest = scripted(ack('web1', 'http'), end)
    const answer = await (await site(guest).call('POST', '/api/v1/assistant', 'guest', { turns: [{ role: 'user', text: 'ack http' }] })).text()
    expect(answer).not.toContain('event: action')
    expect(toolAnswer(guest)).toMatchObject({ is_error: true, content: 'web1 / http: this user is not a contact that may send commands (can_submit_commands)' })

    const gone = scripted(ack('web9', 'http'), end)
    const missing = await (await site(gone).call('POST', '/api/v1/assistant', 'ann', { turns: [{ role: 'user', text: 'ack http' }] })).text()
    expect(missing).not.toContain('event: action')
    expect(toolAnswer(gone)).toMatchObject({ is_error: true, content: 'not found on site, or not shown to this user: web9 / http' })

    const viewer = scripted(ack('web1', 'http'), end)
    await (await site(viewer).call('POST', '/api/v1/assistant', 'viewer', { turns: [{ role: 'user', text: 'ack http' }] })).text()
    expect(toolAnswer(viewer)).toMatchObject({ is_error: true, content: 'this user is read-only' })

    const down = scripted(ack('broken', 'http'), end)
    await (await site(down).call('POST', '/api/v1/assistant', 'ann', { turns: [{ role: 'user', text: 'ack http' }] })).text()
    expect(toolAnswer(down)?.is_error).toBe(true)
    expect(toolAnswer(down)?.content).toContain('the engine is not answering')

    const elsewhere = scripted({ ...ack('web1', 'http'), content: [{ ...ack('web1', 'http').content[0]!, input: { backend: 'other', action: 'recheck', targets: [{ host: 'web1' }] } }] }, end)
    await (await site(elsewhere).call('POST', '/api/v1/assistant', 'ann', { turns: [{ role: 'user', text: 'recheck' }] })).text()
    expect(toolAnswer(elsewhere)).toMatchObject({ is_error: true, content: "no backend 'other'" })
  })
})

describe('the assistant over HTTP', () => {
  function site(send: Send) {
    const asked: string[] = []
    const backend: Backend = {
      name: 'site',
      query: async (request) => {
        asked.push(request)
        if (request.startsWith('GET contactgroups')) return [['admins', ['ann']]]
        if (request.startsWith('GET contacts')) return [[1]]
        return [['web1', 0]]
      },
      command: async () => undefined,
      enforcesAuth: async () => true,
    }
    const store = new Store(':memory:')
    const assistant = new Assistant(store, { on: true, model: 'claude-opus-5-5', effort: 'medium', users: ['ann', 'ops'] }, { anthropic: anthropicModel(send) })
    const app = buildApp({
      backends: [backend],
      store,
      events: new Events([]),
      roles: new RolesConfig({ authorized_contactgroup_for_all_hosts: ['admins'], authorized_for_config_edit: ['ann', 'boss'] }),
      limiter: new Limiter(),
      cookieSecure: false,
      assistant,
    })
    const as = (user: string) => ({ Authorization: `Bearer ${store.newToken(user, 't').token}`, 'Content-Type': 'application/json' })
    const call = (method: string, path: string, user: string, body?: unknown) => app.request(path, { method, headers: as(user), body: body === undefined ? undefined : JSON.stringify(body) })
    return { asked, store, call }
  }

  it('is offered to whom it is for, and its key set by config_edit only', async () => {
    const { call, store } = site(scripted())
    const state = async (user: string) => ((await (await call('GET', '/api/v1/session', user)).json()) as { assistant?: unknown }).assistant
    expect(await state('ann')).toEqual({ ready: false, key: false, set_key: true })
    expect(await state('ops')).toEqual({ ready: false, key: false, set_key: false })
    expect(await state('boss')).toEqual({ ready: false, key: false, set_key: true })
    expect(await state('bob')).toBeUndefined()

    expect((await call('PUT', '/api/v1/assistant/key', 'ops', { key: 'test-key-not-real-0123456789' })).status).toBe(403)
    expect((await call('PUT', '/api/v1/assistant/key', 'ann', { key: 'test-key-not-real-0123456789' })).status).toBe(200)
    expect(await state('ops')).toEqual({ ready: true, key: true, set_key: false })
    // The key is never sent back.
    expect(JSON.stringify(await (await call('GET', '/api/v1/session', 'ann')).json())).not.toContain('test-key-not-real')
    expect(store.auditTail(5).some((row) => row.action === 'assistant key')).toBe(true)
  })

  it('tries a model on the site, with questions whose answers it knows, and keeps how it did', async () => {
    const look = (id: string, table: string) => ({ content: [{ type: 'tool_use', id, name: 'livestatus_query', input: { table, columns: ['name'] } }] as Block[], stop: 'tool_use' })
    const say = (text: string) => ({ content: [{ type: 'text', text }] as Block[], stop: 'end_turn' })
    // The site: web1 up, one critical service (the fake backend's one row).
    const { call, store } = site(scripted(look('a', 'hosts'), say('No hosts are down.'), look('b', 'services'), say('1 service is critical: web1.'), say('None are down.'), say('3')))
    expect((await call('PUT', '/api/v1/assistant/key', 'ann', { key: 'test-key-not-real-0123456789' })).status).toBe(200)
    expect((await call('POST', '/api/v1/assistant/test', 'ops', { model: 'claude-opus-5-5' })).status).toBe(403)
    const right = await (await call('POST', '/api/v1/assistant/test', 'ann', { model: 'claude-opus-5-5' })).json()
    expect(right).toMatchObject({ ok: true, checks: [{ question: 'hosts down', ok: true }, { question: 'services critical', ok: true }] })
    // Answered without looking: wrong, whatever it said.
    const guessed = await (await call('POST', '/api/v1/assistant/test', 'ann', { model: 'claude-sonnet-5-5' })).json()
    expect(guessed).toMatchObject({ ok: false, checks: [{ ok: false, why: 'did not look it up' }, { ok: false, why: 'did not look it up' }] })
    const kept = JSON.parse(store.pref('', 'assistant-tests') ?? '{}')
    expect(Object.keys(kept).sort()).toEqual(['anthropic claude-opus-5-5', 'anthropic claude-sonnet-5-5'])
    expect(store.auditTail(5).some((row) => row.action === 'assistant model test')).toBe(true)
  })

  it('scores the answer after the last look, names only hosts that are down, and keeps no failure that is not the model\'s', async () => {
    const look = (id: string, table: string, before = '') => ({
      content: [...(before ? [{ type: 'text', text: before }] : []), { type: 'tool_use', id, name: 'livestatus_query', input: { table, columns: ['name'] } }] as Block[],
      stop: 'tool_use',
    })
    const say = (text: string) => ({ content: [{ type: 'text', text }] as Block[], stop: 'end_turn' })
    // The site: web1 up, one critical service. Named as down while up:
    // wrong. A number written before looking is not the answer.
    const { call, store } = site(
      scripted(
        look('a', 'hosts'),
        say('web1 is down; no others are.'),
        look('b', 'services', 'Let me count 2 things.'),
        say('1 is critical.'),
        look('c', 'hosts'),
        say('None. All hosts (web1) are UP.'),
        look('d', 'services'),
        say('1'),
        { content: [], stop: 'refusal' },
        { content: [], stop: 'refusal' },
      ),
    )
    expect((await call('PUT', '/api/v1/assistant/key', 'ann', { key: 'test-key-not-real-0123456789' })).status).toBe(200)
    const scored = await (await call('POST', '/api/v1/assistant/test', 'ann', { model: 'claude-opus-5-5' })).json()
    expect(scored).toMatchObject({ ok: false, checks: [{ ok: false, why: 'did not answer as asked: "no others are"' }, { ok: true }] })
    // Opening with none, then listing the hosts that are up: right.
    expect(await (await call('POST', '/api/v1/assistant/test', 'ann', { model: 'claude-haiku-5-5' })).json()).toMatchObject({ ok: true })
    // The model's own failure (it declines) is kept, as wrong.
    const declined = await (await call('POST', '/api/v1/assistant/test', 'ann', { model: 'claude-opus-5-1' })).json()
    expect(declined).toMatchObject({ ok: false, checks: [{ why: 'the model declined to answer this' }, { why: 'the model declined to answer this' }] })
    // The service failing (here: the script runs out) is refused, not kept.
    const failed = await call('POST', '/api/v1/assistant/test', 'ann', { model: 'claude-sonnet-5-5' })
    expect(failed.status).toBe(400)
    expect(Object.keys(JSON.parse(store.pref('', 'assistant-tests') ?? '{}')).sort()).toEqual(['anthropic claude-haiku-5-5', 'anthropic claude-opus-5-1', 'anthropic claude-opus-5-5'])
    // A key typed for a plain-http address elsewhere is not sent.
    const plain = await call('POST', '/api/v1/assistant/test', 'ann', { service: 'openai', url: 'http://llm.example.com/v1', model: 'gpt-x', key: 'sk-not-real-000000' })
    expect(plain.status).toBe(400)
    expect(await plain.text()).toContain('only over https')
    expect(store.auditTail(10).filter((row) => row.action === 'assistant model test').length).toBeGreaterThanOrEqual(2)
  })

  it('has its service, address and model set by config_edit only, the key never shown', async () => {
    const { call, store } = site(scripted())
    expect((await call('GET', '/api/v1/assistant/settings', 'ops')).status).toBe(403)
    expect((await call('PUT', '/api/v1/assistant/settings', 'ops', { service: 'ollama', model: 'qwen3:8b' })).status).toBe(403)
    expect((await call('POST', '/api/v1/assistant/models', 'ops', { service: 'ollama' })).status).toBe(403)
    expect((await call('POST', '/api/v1/assistant/pull', 'ops', { service: 'ollama', name: 'qwen3:8b' })).status).toBe(403)
    // Fetched from Ollama only, and only a model's name.
    expect((await call('POST', '/api/v1/assistant/pull', 'ann', { service: 'openai', url: 'https://api.example.com/v1', name: 'gpt-x' })).status).toBe(400)
    expect((await call('POST', '/api/v1/assistant/pull', 'ann', { service: 'ollama', name: '../x y' })).status).toBe(400)
    expect(await (await call('GET', '/api/v1/assistant/settings', 'ann')).json()).toMatchObject({ service: 'anthropic', model: 'claude-opus-5-5', key: false })

    const put = await call('PUT', '/api/v1/assistant/settings', 'ann', { service: 'openai', url: 'https://api.example.com/v1', model: 'gpt-x', key: 'test-key-not-real-000' })
    expect(put.status).toBe(200)
    const shown = await put.text()
    expect(shown).not.toContain('test-key-not-real-000')
    expect(JSON.parse(shown)).toMatchObject({ service: 'openai', url: 'https://api.example.com/v1', model: 'gpt-x', key: true })
    const state = async (user: string) => ((await (await call('GET', '/api/v1/session', user)).json()) as { assistant?: unknown }).assistant
    expect(await state('ops')).toEqual({ ready: true, key: true, set_key: false })
    expect(store.auditTail(5).find((row) => row.action === 'assistant settings')?.detail).toBe('on for ann ops: openai https://api.example.com/v1 gpt-x, key set')

    expect((await call('PUT', '/api/v1/assistant/settings', 'ann', { service: 'ollama', url: 'http://192.0.2.9:11434', model: 'qwen3:8b', key: 'secret-0000000' })).status).toBe(400)
  })

  it('answers as a stream, reading as the user who asks', async () => {
    const send = scripted(
      { content: [{ type: 'tool_use', id: 'u1', name: 'livestatus_query', input: { table: 'hosts', columns: ['name', 'state'] } }], stop: 'tool_use' },
      { content: [{ type: 'text', text: 'All up.' }], stop: 'end_turn' },
    )
    const { call, asked, store } = site(send)
    await call('PUT', '/api/v1/assistant/key', 'ann', { key: 'test-key-not-real-0123456789' })

    expect((await call('POST', '/api/v1/assistant', 'bob', { turns: [{ role: 'user', text: 'hi' }] })).status).toBe(403)
    expect((await call('POST', '/api/v1/assistant', 'ops', { turns: [] })).status).toBe(400)

    const answer = await call('POST', '/api/v1/assistant', 'ops', { turns: [{ role: 'user', text: 'anything down?' }], about: { backend: 'site', host: 'web1' } })
    expect(answer.status).toBe(200)
    const text = await answer.text()
    expect(text).toContain('event: tool')
    expect(text).toContain('"text":"All up."')
    expect(text).toContain('event: done')
    // ops is no admin: the engine was asked as ops.
    expect(asked.find((r) => r.startsWith('GET hosts\nColumns: name state'))).toContain('AuthUser: ops')
    expect(store.auditTail(5).find((row) => row.action === 'assistant')?.detail).toBe('2 steps, 220 tokens in, 10 out')
  })
})


describe('scoring a model test', () => {
  const site = (down: string[]) => ({ all: new Set(['web1', 'web2', 'db1', 'router']), down: new Set(down) })
  it('takes the hosts down as names or none, and nothing else', () => {
    const one = site(['web1'])
    const none = site([])
    expect(judgeHosts('web1', one, one)).toBe('')
    expect(judgeHosts('- `web1` (DOWN)', one, one)).toBe('')
    expect(judgeHosts('web1 is down.', one, one)).toBe('')
    expect(judgeHosts('None', none, none)).toBe('')
    expect(judgeHosts('No hosts are down or unreachable right now.', none, none)).toBe('')
    expect(judgeHosts('None. All hosts are up.', none, none)).toBe('')
    // Wrong.
    expect(judgeHosts('None', one, one)).toBe('said none are')
    expect(judgeHosts('web1, db1', one, one)).toBe('named db1, not down')
    expect(judgeHosts('web2', one, one)).toBe('missed web1')
    expect(judgeHosts('srv-ghost', none, none)).toBe('did not answer as asked: "srv-ghost"')
    expect(judgeHosts('None of the hosts except web1 are down.', none, none)).toMatch(/^did not answer as asked/)
    expect(judgeHosts('No. web1 is down', none, none)).toBe('said none, and named hosts')
    // Not as asked, so not judged right, whatever is in it.
    expect(judgeHosts('No hosts are unreachable; web1 is down.', one, one)).toMatch(/^did not answer as asked/)
    expect(judgeHosts('web1 is DOWN. The other hosts are UP.', one, one)).toMatch(/^did not answer as asked/)
    // Changed meanwhile: either is right; down all along must be named.
    expect(judgeHosts('None', one, none)).toBe('')
    expect(judgeHosts('web1', one, none)).toBe('')
    expect(judgeHosts('web1', site(['web1', 'web2']), site(['web1', 'web2']))).toBe('missed web2')
    // A host named like a word: only as a name.
    expect(judgeHosts('router', site(['router']), site(['router']))).toBe('')
  })

  it('does not take a sentence that starts like none for none', () => {
    const none = site([])
    for (const text of ['No hosts other than web1 are down', 'All hosts are up apart from db1', 'No hosts are up', 'None of them are reachable', 'There are no hosts I could query']) {
      expect(judgeHosts(text, none, none)).toMatch(/^did not answer as asked/)
    }
  })

  it('takes names as they are: addresses, underscores, "and", none, case, every host down', () => {
    const names = (down: string[]) => ({ all: new Set(['192.0.2.3', 'db_primary', 'web_1', 'web1', 'lb-and-proxy', 'none', 'WEB2', 'web2', ...Array.from({ length: 15 }, (_, n) => `h${n}`)]), down: new Set(down) })
    const at = (down: string[]) => [names(down), names(down)] as const
    expect(judgeHosts('192.0.2.3', ...at(['192.0.2.3']))).toBe('')
    expect(judgeHosts('1. 192.0.2.3', ...at(['192.0.2.3']))).toBe('')
    expect(judgeHosts('db_primary', ...at(['db_primary']))).toBe('')
    expect(judgeHosts('db\\_primary', ...at(['db_primary']))).toBe('')
    // web_1 is not web1.
    expect(judgeHosts('web_1', ...at(['web1']))).toBe('missed web1')
    expect(judgeHosts('lb-and-proxy', ...at(['lb-and-proxy']))).toBe('')
    expect(judgeHosts('none', ...at(['none']))).toBe('')
    expect(judgeHosts('WEB2', ...at(['web2']))).toBe('missed web2')
    // More than ten down: each must be named.
    const many = Array.from({ length: 15 }, (_, n) => `h${n}`)
    expect(judgeHosts(many.slice(0, 10).join(', '), ...at(many))).toBe('missed h10, h11, h12, h13, h14')
    expect(judgeHosts(many.join(', '), ...at(many))).toBe('')
  })

  it('takes the count as the first number that is no date or time', () => {
    expect(judgeCount('3', 3, 3)).toBe('')
    expect(judgeCount('**3**', 3, 3)).toBe('')
    expect(judgeCount('As of 2026-12-01T14:05:00Z, 3 services are critical', 3, 3)).toBe('')
    expect(judgeCount('At 14:05, 3.', 3, 3)).toBe('')
    expect(judgeCount('None', 0, 0)).toBe('')
    expect(judgeCount('2', 3, 2)).toBe('')
    expect(judgeCount('1', 7, 7)).toBe('said 1, not 7')
    expect(judgeCount('many', 3, 4)).toBe('said no number, not 3 or 4')
    // Digits in a name are no number; none only as the answer.
    expect(judgeCount('db3: disk critical', 3, 3)).toBe('said no number, not 3')
    expect(judgeCount('I could not tell, there is no data', 0, 0)).toBe('said no number, not 0')
  })
})
