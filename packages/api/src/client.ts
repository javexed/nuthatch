// The client of the nuthatch server.
//
// In a browser it relies on the session's cookie and sends the session's
// CSRF value with every request that changes something. Given a token
// (the phone app), it sends that instead and needs neither.

import type { Command, FirewallGap, ConfigChange, ConfigResult, ConfigState, Dashboard, DiagramAnswer, Discovery, DashboardDraft, GraphAnswer, ManyDowntime, PassiveInfo, PauseState, PushState, Query, QueryAnswer, ServerEvent, Session, Stats, StatsAnswer, TailnetMachine, Token, AgentInstall, AgentRow, AgentSigning, SshLogin, HostInventory, DeliverySettings, AssistantEvent, AssistantTurn, AssistantService, AssistantSettings, AssistantSettingsChange, McpSettings, Joins, Hardware, ModelInfo, ModelSize, ModelTest, ProbeAnswer, PullEvent, SetupAnswer } from './types.ts'

/** How long the stream of events may say nothing before it is opened anew. */
export const EVENTS_SILENCE = 40_000

export class ApiError extends Error {
  readonly status: number
  /** What else the server said, such as the output of an engine's check. */
  readonly detail: Record<string, unknown>

  constructor(status: number, message: string, detail: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.detail = detail
  }
}

export interface ClientOptions {
  /** Where the server is; the page's own origin when left out. */
  base?: string
  token?: string
  fetch?: typeof fetch
}

/** Reads server-sent events off a stream of text, one at a time. */
export function parseEvents(buffer: string): { events: { event: string; data: string }[]; rest: string } {
  const events: { event: string; data: string }[] = []
  let at: number
  while ((at = buffer.indexOf('\n\n')) >= 0) {
    const block = buffer.slice(0, at)
    buffer = buffer.slice(at + 2)
    let event = 'message'
    const data: string[] = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    }
    if (data.length > 0) events.push({ event, data: data.join('\n') })
  }
  return { events, rest: buffer }
}

export class Client {
  private csrf: string | null = null
  private readonly base: string
  private readonly token?: string
  private readonly fetch: typeof fetch

  constructor(options: ClientOptions = {}) {
    this.base = (options.base ?? '').replace(/\/$/, '')
    this.token = options.token
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  }

  private headers(changes: boolean): Record<string, string> {
    const headers: Record<string, string> = {}
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`
    else if (changes && this.csrf) headers['X-Nuthatch-CSRF'] = this.csrf
    return headers
  }

  private async call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers = this.headers(method !== 'GET')
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const answer = await this.fetch(this.base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: this.token ? 'omit' : 'same-origin',
      ...(signal ? { signal } : {}),
    })
    const text = await answer.text()
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      // Not JSON: a proxy's error page, most likely.
    }
    if (!answer.ok) {
      let message = (parsed as { error?: string } | null)?.error ?? `the server answered ${answer.status}`
      // The server's answer for a path it does not have: a page newer than the server.
      if (answer.status === 404 && message === 'no such thing' && path.startsWith('/api/')) message = 'not on this server: it is older than this page'
      throw new ApiError(answer.status, message, typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {})
    }
    return parsed as T
  }

  async login(user: string, password: string): Promise<void> {
    const made = await this.call<{ csrf: string }>('POST', '/api/v1/login', { user, password })
    this.csrf = made.csrf
  }

  /**
   * Logs in for a token, as an app does that is not served by the server
   * itself. The answer's token goes into a new client.
   */
  loginForToken(user: string, password: string, device: string): Promise<{ user: string; token: string; id: number }> {
    return this.call('POST', '/api/v1/login', { user, password, token: device })
  }

  async logout(): Promise<void> {
    await this.call('POST', '/api/v1/logout', {})
    this.csrf = null
  }

  /** Who is logged in. Throws an ApiError with status 401 when nobody is. */
  async session(): Promise<Session> {
    const session = await this.call<Session>('GET', '/api/v1/session')
    this.csrf = session.csrf
    return session
  }

  query<C extends string>(query: Query<C>): Promise<QueryAnswer<C>> {
    return this.call('POST', '/api/v1/query', query)
  }

  stats(stats: Stats): Promise<StatsAnswer> {
    return this.call('POST', '/api/v1/stats', stats)
  }

  command(command: Command): Promise<{ sent: string }> {
    return this.call('POST', '/api/v1/command', { ...command, args: command.args.map(String) })
  }

  /** Which hosts (one name each) or services (host, description) fit; and, without `dry_run`, a downtime for each. */
  downtimeMany(downtime: ManyDowntime): Promise<{ matches: string[][] }> {
    return this.call('POST', '/api/v1/downtime-many', downtime)
  }

  /** The members of a service that stands for others; `aggregate: false` for any other. */
  aggregate(backend: string, host: string, service: string): Promise<{ aggregate: boolean; min?: string; members?: { host: string; service?: string; state: number; checked: boolean }[] }> {
    const query = new URLSearchParams({ host, service })
    return this.call('GET', `/api/v1/aggregate/${encodeURIComponent(backend)}?${query.toString()}`)
  }

  passive(): Promise<{ services: { backend: string; host: string; service: string; state: number; last: number; output: string }[] }> {
    return this.call('GET', '/api/v1/passive')
  }

  passiveInfo(backend: string, host: string, service: string): Promise<PassiveInfo> {
    const query = new URLSearchParams({ host, service })
    return this.call('GET', `/api/v1/passive-info/${encodeURIComponent(backend)}?${query.toString()}`)
  }

  /** `addresses`: where hosts may reach nuthatch, when it has its own listener for them. */
  /** With `host`, the address on that host's network comes first; `firewall`:
   * what this machine's firewall keeps out of the agent ports. */
  agents(backend: string, host?: string): Promise<{ agents: AgentRow[]; addresses?: string[]; firewall?: FirewallGap[] }> {
    return this.call('GET', `/api/v1/agents/${encodeURIComponent(backend)}${host ? `?host=${encodeURIComponent(host)}` : ''}`)
  }

  installAgent(backend: string, host: string, os: 'linux' | 'windows', nrpe: boolean, plugins: boolean, address?: string): Promise<AgentInstall> {
    return this.call('POST', `/api/v1/agents/${encodeURIComponent(backend)}`, { host, os, nrpe, plugins, ...(address ? { address } : {}) })
  }

  /** The keys of the SSH server at an address, to be shown before logging in. */
  sshKeys(backend: string, address: string, port: number): Promise<{ keys: { type: string; fingerprint: string }[] }> {
    return this.call('POST', `/api/v1/agents/${encodeURIComponent(backend)}/ssh-keys`, { address, port })
  }

  /** Installs over SSH, with a login for this run alone; the answer is a job to follow. */
  installAgentOverSsh(backend: string, install: { host: string; os: 'linux' | 'windows'; nrpe: boolean; plugins: boolean; address?: string }, ssh: SshLogin): Promise<{ job: string }> {
    return this.call('POST', `/api/v1/agents/${encodeURIComponent(backend)}/ssh`, { ...install, ssh })
  }

  agentJob(id: string): Promise<{ done: boolean; ok: boolean; output: string }> {
    return this.call('GET', `/api/v1/agents/jobs/${encodeURIComponent(id)}`)
  }

  /** What a host's agent says it is, and the checks proposed from it; null before it has said. */
  inventory(backend: string, host: string): Promise<{ inventory: HostInventory | null; agent: AgentRow | null }> {
    return this.call('GET', `/api/v1/agents/${encodeURIComponent(backend)}/${encodeURIComponent(host)}/inventory`)
  }

  /** Takes up proposed checks (added to the host's config) and sets others aside. */
  proposals(backend: string, host: string, add: string[], dismiss: string[]): Promise<{ added: string[] }> {
    return this.call('POST', `/api/v1/agents/${encodeURIComponent(backend)}/${encodeURIComponent(host)}/proposals`, { add, dismiss })
  }

  /** Asks for a host's agent to be updated, at its next asking for updates. */
  updateAgent(backend: string, host: string): Promise<Record<string, never>> {
    return this.call('POST', `/api/v1/agents/${encodeURIComponent(backend)}/${encodeURIComponent(host)}/update`, {})
  }

  /** The key that signs the agent binaries, and whether they are signed. */
  agentSigning(): Promise<AgentSigning> {
    return this.call('GET', '/api/v1/agent-signing')
  }

  /** A new signing key: made by nuthatch, or a certificate and its key. */
  setAgentSigningKey(key: { make: true } | { cert: string; key: string }): Promise<AgentSigning> {
    return this.call('PUT', '/api/v1/agent-signing/key', key)
  }

  removeAgentSigningKey(): Promise<AgentSigning> {
    return this.call('DELETE', '/api/v1/agent-signing/key')
  }

  /** The dashboard to start on, the user's own or (config_edit) everyone's; null: none. */
  setStart(dashboard: number | null, everyone = false): Promise<{ start?: { id: number; mine: boolean }; site_start?: number }> {
    return this.call('PUT', '/api/v1/start', { dashboard, everyone })
  }

  /** Join codes in force, and the machines waiting to join (config_edit). */
  joins(backend: string): Promise<Joins> {
    return this.call('GET', `/api/v1/agents/${encodeURIComponent(backend)}/joins`)
  }

  /** A new join code: its command, shown once. */
  makeJoin(backend: string, hours: number, uses: number): Promise<{ id: string; until: number; uses: number; command: string }> {
    return this.call('POST', `/api/v1/agents/${encodeURIComponent(backend)}/joins`, { hours, uses })
  }

  revokeJoin(backend: string, id: string): Promise<Joins> {
    return this.call('DELETE', `/api/v1/agents/${encodeURIComponent(backend)}/joins/${encodeURIComponent(id)}`)
  }

  /** Approves a machine waiting to join, as `host`, or refuses it;
   * `existing`: knowingly, for a host the engine has already. */
  answerJoin(backend: string, id: string, approve: boolean, host?: string, existing = false): Promise<Joins> {
    return this.call('POST', `/api/v1/agents/${encodeURIComponent(backend)}/joins/waiting/${encodeURIComponent(id)}`, { approve, ...(host ? { host } : {}), ...(existing ? { existing } : {}) })
  }

  /** Keys kept away from nuthatch: the certificates of the signing key and the recovery key, PEM. */
  setOfflineSigning(signing: string, recovery: string): Promise<AgentSigning> {
    return this.call('PUT', '/api/v1/agent-signing/offline', { signing, recovery })
  }

  removeOfflineSigning(): Promise<AgentSigning> {
    return this.call('DELETE', '/api/v1/agent-signing/offline')
  }

  /** Signs the agent binaries served now. */
  signAgents(): Promise<AgentSigning> {
    return this.call('POST', '/api/v1/agent-signing/sign')
  }

  removeAgent(backend: string, host: string): Promise<Record<string, never>> {
    return this.call('DELETE', `/api/v1/agents/${encodeURIComponent(backend)}/${encodeURIComponent(host)}`)
  }

  tokens(): Promise<Token[]> {
    return this.call('GET', '/api/v1/tokens')
  }

  newToken(name: string, readOnly = false): Promise<Token & { token: string }> {
    return this.call('POST', '/api/v1/tokens', { name, ...(readOnly ? { read_only: true } : {}) })
  }

  deleteToken(id: number): Promise<void> {
    return this.call('DELETE', `/api/v1/tokens/${id}`)
  }

  pref<T>(key: string): Promise<T | null> {
    return this.call('GET', `/api/v1/prefs/${encodeURIComponent(key)}`)
  }

  setPref(key: string, value: unknown): Promise<void> {
    return this.call('PUT', `/api/v1/prefs/${encodeURIComponent(key)}`, value)
  }

  /** The user's own dashboards, and those shared with everyone. */
  dashboards(): Promise<Dashboard[]> {
    return this.call('GET', '/api/v1/dashboards')
  }

  /** A diagram panel of a dashboard, drawn with the states as this user may see them. */
  diagram(dashboard: number, panel: number): Promise<DiagramAnswer> {
    return this.call('GET', `/api/v1/diagram?dashboard=${dashboard}&panel=${panel}`)
  }

  /** A dashboard; `seen`: it counts as the one opened last (not on a wall). */
  dashboard(id: number, seen = true): Promise<Dashboard> {
    return this.call('GET', `/api/v1/dashboards/${id}${seen ? '' : '?seen=0'}`)
  }

  newDashboard(draft: DashboardDraft): Promise<Dashboard> {
    return this.call('POST', '/api/v1/dashboards', draft)
  }

  saveDashboard(id: number, draft: DashboardDraft): Promise<Dashboard> {
    return this.call('PUT', `/api/v1/dashboards/${id}`, draft)
  }

  deleteDashboard(id: number): Promise<void> {
    return this.call('DELETE', `/api/v1/dashboards/${id}`)
  }

  /** The performance data of a host (no service) or a service over the last
   * hours, or from one moment to another (seconds). */
  graph(backend: string, host: string, service: string | undefined, over: number | { from: number; to: number }): Promise<GraphAnswer> {
    const query = new URLSearchParams({ backend, host, service: service ?? '', ...(typeof over === 'number' ? { hours: String(over) } : { from: String(Math.floor(over.from)), to: String(Math.ceil(over.to)) }) })
    return this.call('GET', `/api/v1/graph?${query.toString()}`)
  }

  notifications(): Promise<PushState> {
    return this.call('GET', '/api/v1/notifications')
  }

  pause(): Promise<PauseState> {
    return this.call('GET', '/api/v1/notifications/pause')
  }

  /** Holds every notification back for so many hours; without a number, until resumed. */
  pauseNotifications(hours?: number): Promise<PauseState> {
    return this.call('POST', '/api/v1/notifications/pause', hours === undefined ? {} : { hours })
  }

  resumeNotifications(): Promise<PauseState> {
    return this.call('POST', '/api/v1/notifications/resume', {})
  }

  /** Subscribes a browser, as its PushSubscription's toJSON() gives it. */
  subscribeNotifications(subscription: unknown, name: string): Promise<void> {
    return this.call('POST', '/api/v1/notifications', { subscription, name })
  }

  removeNotifications(endpoint: string): Promise<void> {
    return this.call('POST', '/api/v1/notifications/remove', { endpoint })
  }

  /** How mail, chat and ntfy are sent (config_edit); `topic` is a fresh ntfy topic to offer. */
  delivery(): Promise<DeliverySettings & { topic: string; base?: string }> {
    return this.call('GET', '/api/v1/delivery')
  }

  /** The mail password is kept when none is given. */
  saveDelivery(settings: DeliverySettings): Promise<DeliverySettings> {
    return this.call('PUT', '/api/v1/delivery', settings)
  }

  testDelivery(test: { kind: 'email'; to: string } | { kind: 'chat'; name: string } | { kind: 'ntfy'; topic: string }): Promise<{ ok: true }> {
    return this.call('POST', '/api/v1/delivery/test', test)
  }

  /** Sends a test notification to all of this user's browsers. */
  testNotifications(): Promise<{ sent: number; gone: number; failed: number }> {
    return this.call('POST', '/api/v1/notifications/test', {})
  }

  /** Looks at a host before it is added: its ports, and the checks suggested. */
  /** `also`: further ports to try, beside the well-known ones. */
  discover(backend: string, target: string, also: number[] = []): Promise<Discovery> {
    return this.call('POST', `/api/v1/config/${encodeURIComponent(backend)}/discover`, { target, also })
  }

  /** The tailnet's machines that the backend's engine has no host for yet. */
  machines(backend: string): Promise<{ available: boolean; machines: TailnetMachine[] }> {
    return this.call('GET', `/api/v1/config/${encodeURIComponent(backend)}/machines`)
  }

  config(backend: string): Promise<ConfigState> {
    return this.call('GET', `/api/v1/config/${encodeURIComponent(backend)}`)
  }

  /**
   * Changes a backend's config: checked by the engine, written, and the
   * engine told to read it. With `dryRun`, only checked.
   */
  changeConfig(backend: string, revision: string, change: ConfigChange, dryRun = false): Promise<ConfigResult> {
    return this.call('POST', `/api/v1/config/${encodeURIComponent(backend)}`, { revision, change, dry_run: dryRun })
  }

  /** Sets the assistant's API key (config_edit); '' takes it away. */
  setAssistantKey(key: string): Promise<{ key: boolean }> {
    return this.call('PUT', '/api/v1/assistant/key', { key })
  }

  /** The assistant's settings (config_edit). */
  assistantSettings(): Promise<AssistantSettings> {
    return this.call('GET', '/api/v1/assistant/settings')
  }

  /** Changes the assistant's settings (config_edit). */
  setAssistantSettings(change: AssistantSettingsChange): Promise<AssistantSettings> {
    return this.call('PUT', '/api/v1/assistant/settings', change)
  }

  /** Whether MCP is on (config_edit). */
  mcpSettings(): Promise<McpSettings> {
    return this.call('GET', '/api/v1/mcp/settings')
  }

  /** Turns MCP on or off (config_edit). */
  setMcpSettings(on: boolean): Promise<McpSettings> {
    return this.call('PUT', '/api/v1/mcp/settings', { on })
  }

  /** What answers at an address typed: a model service, or what to do (config_edit). */
  probeAssistant(address: string, key?: string): Promise<ProbeAnswer> {
    return this.call('POST', '/api/v1/assistant/probe', { address, ...(key ? { key } : {}) })
  }

  /** The model services answering on the server's machine, and its hardware (config_edit). */
  assistantSetup(): Promise<SetupAnswer> {
    return this.call('GET', '/api/v1/assistant/setup')
  }

  /** A model's download size, and whether it fits an Ollama on the server's machine (config_edit). */
  modelSize(name: string, url: string): Promise<ModelSize> {
    return this.call('POST', '/api/v1/assistant/model-size', { name, url })
  }

  /** The models a service offers, for picking one (config_edit). */
  assistantModels(
    service: AssistantService,
    url: string,
    key?: string,
  ): Promise<{ models: string[]; details?: ModelInfo[]; tests?: Record<string, ModelTest>; suggested?: { name: string; gpu_gb?: number }[]; hardware?: Hardware; advice?: { gpu_gb: number; best?: string } }> {
    return this.call('POST', '/api/v1/assistant/models', { service, url, ...(key ? { key } : {}) })
  }

  /** Tries a model on this site (config_edit); takes up to a few minutes. */
  testModel(service: AssistantService, url: string, model: string, key?: string, signal?: AbortSignal): Promise<ModelTest> {
    return this.call('POST', '/api/v1/assistant/test', { service, url, model, ...(key ? { key } : {}) }, signal)
  }

  /** Has Ollama fetch a model (config_edit): its progress to `onEvent`, until done or failed. */
  async pullModel(url: string, name: string, onEvent: (event: PullEvent) => void, signal: AbortSignal, key?: string): Promise<void> {
    const answer = await this.fetch(this.base + '/api/v1/assistant/pull', {
      method: 'POST',
      headers: { ...this.headers(true), 'Content-Type': 'application/json' },
      body: JSON.stringify({ service: 'ollama', url, name, ...(key ? { key } : {}) }),
      credentials: this.token ? 'omit' : 'same-origin',
      signal,
    })
    if (!answer.ok || !answer.body) {
      let message = `the server answered ${answer.status}`
      try {
        message = ((await answer.json()) as { error?: string }).error ?? message
      } catch {
        // Not JSON.
      }
      throw new ApiError(answer.status, message)
    }
    const reader = answer.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const parsed = parseEvents(buffer + (value ?? '').replace(/\r\n/g, '\n'))
      buffer = parsed.rest
      for (const { data } of parsed.events) onEvent(JSON.parse(data) as PullEvent)
    }
  }

  /**
   * Asks the assistant: the answer comes to `onEvent` as it is written,
   * until it is done, fails, or `signal` aborts.
   */
  async ask(turns: AssistantTurn[], about: { backend: string; host: string; service?: string } | undefined, onEvent: (event: AssistantEvent) => void, signal: AbortSignal): Promise<void> {
    const headers = { ...this.headers(true), 'Content-Type': 'application/json' }
    const answer = await this.fetch(this.base + '/api/v1/assistant', {
      method: 'POST',
      headers,
      body: JSON.stringify({ turns, ...(about ? { about } : {}) }),
      credentials: this.token ? 'omit' : 'same-origin',
      signal,
    })
    if (!answer.ok || !answer.body) {
      let message = `the server answered ${answer.status}`
      try {
        message = ((await answer.json()) as { error?: string }).error ?? message
      } catch {
        // Not JSON.
      }
      throw new ApiError(answer.status, message)
    }
    const reader = answer.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const parsed = parseEvents(buffer + (value ?? '').replace(/\r\n/g, '\n'))
      buffer = parsed.rest
      for (const { data } of parsed.events) onEvent(JSON.parse(data) as AssistantEvent)
    }
  }

  /**
   * Listens for the server's events until `signal` aborts, connecting
   * again when the connection breaks. Read with fetch, not EventSource,
   * which cannot send a token.
   */
  async events(onEvent: (event: ServerEvent) => void, signal: AbortSignal): Promise<void> {
    let pause = 1000
    while (!signal.aborted) {
      try {
        const answer = await this.fetch(this.base + '/api/v1/events', {
          headers: this.headers(false),
          credentials: this.token ? 'omit' : 'same-origin',
          signal,
        })
        if (answer.status === 401) throw new ApiError(401, 'log in first')
        if (!answer.ok || !answer.body) throw new Error(`the server answered ${answer.status}`)
        pause = 1000
        onEvent({ type: 'connected' })
        // What happened while not connected is not known.
        onEvent({ type: 'changed' })
        const reader = answer.body.pipeThrough(new TextDecoderStream()).getReader()
        let buffer = ''
        for (;;) {
          // The server writes a line every 15 seconds: a stream silent for
          // 40 is one whose connection died without saying so.
          let quiet: ReturnType<typeof setTimeout> | undefined
          const silent = new Promise<never>((_, reject) => {
            quiet = setTimeout(() => reject(new Error('the stream went silent')), EVENTS_SILENCE)
          })
          let read: { value?: string; done: boolean }
          try {
            read = await Promise.race([reader.read(), silent])
          } catch (err) {
            void reader.cancel().catch(() => undefined)
            throw err
          } finally {
            clearTimeout(quiet)
          }
          const { value, done } = read
          if (done) break
          const parsed = parseEvents(buffer + (value ?? '').replace(/\r\n/g, '\n'))
          buffer = parsed.rest
          for (const { event, data } of parsed.events) {
            const body = JSON.parse(data) as Record<string, unknown>
            if (event === 'changed') onEvent({ type: 'changed', backend: body.backend as string | undefined })
            else if (event === 'backend') onEvent({ type: 'backend', name: body.name as string, ok: body.ok as boolean })
          }
        }
      } catch (err) {
        if (signal.aborted || (err instanceof ApiError && err.status === 401)) return
      }
      if (signal.aborted) return
      onEvent({ type: 'disconnected' })
      await new Promise((resolve) => setTimeout(resolve, pause))
      pause = Math.min(pause * 2, 30000)
    }
  }
}
