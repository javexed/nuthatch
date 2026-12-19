// The HTTP side: who a request is from, and the routes.

import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { AgentRow, AssistantAction, AssistantState, BackendStatus, ModelSize, QueryAnswer, Role, Session as SessionAnswer, SetupAnswer, StatsAnswer } from '@nuthatch/api'
import { getConnInfo } from '@hono/node-server/conninfo'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getCookie } from 'hono/cookie'
import { streamSSE } from 'hono/streaming'
import { type Htpasswd, type Limiter, type ProxyLogin, proxiedUser } from './auth.ts'
import { type Assistant, type Reader, conversation, failure } from './assistant.ts'
import { mcp } from './mcp.ts'
import { ModelError, checkUrl } from './models.ts'
import { type Agents, type Install, InstallCodes, type Pin, type Served, agentName, binaries, binariesVersion, binaryFor, engineOf, installCommand, linuxScript, sshCommand, windowsScript } from './agents.ts'
import { AgentSigning, selfSigned, uploaded } from './signing.ts'
import { Joins, joinScript } from './joins.ts'
import { nearestFirst, networksOf, probeCommand, readProbe, ufwGaps } from './reach.ts'
import { hostKeys, runOver, sshAddress, sshUser } from './ssh.ts'
import type { Backend } from './backend.ts'
import { COMMAND_NAMES, type Target, checkCommand, isService } from './commands.ts'
import { type ConfigAdmin, Conflict, Unverified } from './configadmin.ts'
import type { HostSetup } from './hostsetup.ts'
import { bodyOf, checkDraft, fromRow } from './dashboards.ts'
import { type TailnetMachine, askTailscale, discover } from './discover.ts'
import type { Events } from './events.ts'
import type { Graphs, Series } from './graphs.ts'
import type { Pusher } from './push.ts'
import { anyWay, checkDelivery, checkReach, newTopic, sendChat, sendMail, sendNtfy, shown } from './delivery.ts'
import { Pause } from './pause.ts'
import { ROLES, Refused, type Roles, type RolesConfig, TABLES, access, checkHeaders, secretColumn } from './policy.ts'
import { checkSubscription } from './webpush.ts'
import { type Prepared, applyStates, bindingsOf, prepare, statesFrom, wanted } from './diagram/live.ts'
import { serialize } from './diagram/xml.ts'
import { Forbidden, combine, combineStats, limits, rows, stats } from './query.ts'
import { RemoteError, type RemoteSite } from './remote.ts'
import { fit, isLocal, localServices, modelSize, needs, ollamaInstalled } from './setup.ts'
import { type Store, now } from './store.ts'

/** The package's version and the git commit it runs from (`0.1.0+df39664`);
 * NUTHATCH_COMMIT gives the commit where git is not there. */
export const VERSION = (() => {
  const base = (JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string }).version
  let commit = process.env.NUTHATCH_COMMIT ?? ''
  if (!commit) {
    try {
      commit = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim()
    } catch {
      // Not a checkout.
    }
  }
  return /^[0-9a-f]{4,40}$/.test(commit) ? `${base}+${commit}` : base
})()
const COOKIE = 'nuthatch_session'
const CSRF_HEADER = 'x-nuthatch-csrf'

export interface Deps {
  backends: Backend[]
  store: Store
  events: Events
  roles: RolesConfig
  limiter: Limiter
  /** The users and their passwords; or, without it, `devUser`. */
  htpasswd?: Htpasswd
  /** Everyone is this user, and nobody logs in. */
  devUser?: string
  /**
   * Tailnet logins and the users they are, for requests that come through
   * `tailscale serve`, which names the tailnet user in Tailscale-User-Login
   * and drops any such header a client sent. Only for a loopback listen
   * behind it (main.ts sees to that).
   */
  tailscaleUsers?: Map<string, string>
  /**
   * A proxy on this machine that signs users in and names them in a header,
   * with a secret only it holds ([proxy_login]). Only for a loopback listen
   * behind it (main.ts sees to that).
   */
  proxyLogin?: ProxyLogin
  /** The tailnet's machines, in place of asking the local tailscale (tests). */
  tailnet?: () => Promise<TailnetMachine[] | null>
  /** The short history of performance data, for graphs; without it, there are none. */
  graphs?: Graphs
  /** Notifications pushed to browsers; without it, nobody can subscribe. */
  pusher?: Pusher
  /** How often (ms) to look whether agent binaries have gone unsigned too
   * long; not at all without it. */
  unsignedEvery?: number
  /** Mark the session's cookie `Secure`: a proxy in front does TLS, or
   * nuthatch itself ([tls]). */
  cookieSecure: boolean
  /** A proxy in front: the client is the last address of its
   * X-Forwarded-For. Left out, as cookieSecure says (before [tls], only a
   * proxy did TLS); with nuthatch's own TLS nobody is in front, and the
   * header, which anyone may send, is not believed. */
  behindProxy?: boolean
  /** The built interface. */
  webRoot?: string
  /** By backend: the config that can be changed here. */
  config?: Map<string, ConfigAdmin>
  /** By backend: checkd's HTTP API, as jobs elsewhere reach it. */
  httpUrls?: Map<string, string>
  /** By backend: checkd's agents, which nuthatch adds and installs. */
  agents?: Map<string, Agents>
  /** What agents said their hosts are, and the checks proposed from it. */
  setup?: HostSetup
  /** The agent binaries, checkd's dist/agent. */
  agentBin?: string
  /** This nuthatch's address as monitored hosts reach it; else the request's. */
  agentBase?: string
  /** `[agents] update = "auto"`: agents that take only signed binaries are
   * updated without asking. */
  agentUpdate?: boolean
  /** nuthatch's own TLS listener for hosts: its port, the addresses hosts
   * reach this machine at, and its certificate's pins. */
  agentListen?: { port: number; addresses: string[]; pin: Pin }
  /** Sites reached through their own nuthatch. */
  remotes?: RemoteSite[]
  /** The origins of apps served elsewhere (the phone app) that may call the API, with a token. */
  appOrigins?: string[]
  /** Other nuthatches that may ask here for their users. */
  peers?: Peer[]
  /** The assistant ([assistant]); without it, there is none. */
  assistant?: Assistant
}

/** A nuthatch elsewhere that shows this site to its users. */
export interface Peer {
  name: string
  /** The SHA-256 of its key, in hex. */
  keyHash: string
  /** It may send no commands and change no config. */
  readOnly: boolean
  /** It may change the config, for users who have the role here. */
  config: boolean
}

/** Who a request is from. */
interface Identity {
  user: string
  /** The session's cookie, when that is how they logged in. */
  cookie?: string
  csrf?: string
  /** Asked for by another nuthatch, for one of its users. */
  peer?: Peer
  /** The API token's name, when that is how they came. */
  token?: string
  /** A token that may only read: the routes of READ_ONLY_ROUTES. */
  readOnly?: boolean
}

/** Tables of the config itself: contacts and how they are reached, commands, time periods. */
const CONFIG_TABLES = new Set(['contacts', 'contactgroups', 'commands', 'timeperiods'])
const STATS_OF = new Set(['sum', 'min', 'max', 'avg', 'std', 'suminv', 'avginv'])

/**
 * A read-only token never reads what can carry a secret (command lines,
 * custom variables such as passive tokens, contacts' addresses), nor the
 * config's own tables, whatever its user's roles: what it reads may go on
 * to an AI client's model. Checked before any site is asked.
 */
function withoutSecrets(sent: Record<string, unknown>): void {
  if (typeof sent.table === 'string' && CONFIG_TABLES.has(sent.table)) throw new Refused(`the table ${sent.table} is not for a read-only token`)
  const named: unknown[] = Array.isArray(sent.columns) ? [...sent.columns] : []
  for (const key of Array.isArray(sent.sort) ? sent.sort : []) named.push((key as { column?: unknown } | null)?.column)
  for (const line of Array.isArray(sent.headers) ? sent.headers : []) {
    if (typeof line !== 'string') continue
    const words = line.replace(/^[A-Za-z]+:/, '').trim().split(/\s+/)
    named.push(STATS_OF.has(words[0] ?? '') ? words[1] : words[0])
  }
  for (const name of named) if (typeof name === 'string' && secretColumn(name)) throw new Refused(`the column ${name} is not for a read-only token`)
}

/** What a read-only token may ask for: the engines' state, never a change, a secret or the config. */
const READ_ONLY_ROUTES = new Set(['GET /api/v1/session', 'POST /api/v1/query', 'POST /api/v1/stats', 'GET /api/v1/graph', 'GET /api/v1/diagram', 'POST /api/v1/mcp', 'GET /api/v1/mcp', 'DELETE /api/v1/mcp'])

/** What nuthatch knows of a user, from the config and the backends. */
interface Who {
  roles: Roles
  /** Per backend: whether the contact of this name may send commands. */
  canSubmit: Record<string, boolean>
}

type Env = { Variables: { identity: Identity } }

/**
 * A name that can be a user's: it goes into Livestatus headers and command
 * lines, so it is one line without the separators of either.
 */
export function userName(name: unknown): name is string {
  // eslint-disable-next-line no-control-regex
  return typeof name === 'string' && name.length > 0 && name.length <= 128 && !/[\u0000-\u001f\u007f;]/.test(name) && name.trim() === name
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
}

const WHO_FOR = 30_000

/** How many hosts or services one downtime for many may cover. */
const MANY = 500

export function buildApp(deps: Deps): Hono<Env> {
  const app = new Hono<Env>()
  const known = new Map<string, { who: Who; at: number }>()

  /**
   * The user's roles and command rights. The contact groups come from the
   * backends, and are remembered for half a minute.
   */
  async function who(user: string): Promise<Who> {
    const cached = known.get(user)
    if (cached && Date.now() - cached.at < WHO_FOR) return cached.who
    const groups = new Set<string>()
    const canSubmit: Record<string, boolean> = {}
    await Promise.all(
      deps.backends.map(async (backend) => {
        try {
          for (const [name, members] of await backend.query('GET contactgroups\nColumns: name members')) {
            if (typeof name === 'string' && Array.isArray(members) && members.includes(user)) groups.add(name)
          }
          const contact = await backend.query(`GET contacts\nColumns: can_submit_commands\nFilter: name = ${user}`)
          canSubmit[backend.name] = contact[0]?.[0] === 1
        } catch {
          canSubmit[backend.name] = false
        }
      }),
    )
    const found = { roles: deps.roles.resolve(user, [...groups]), canSubmit }
    known.set(user, { who: found, at: Date.now() })
    return found
  }

  const remotes = deps.remotes ?? []
  for (const site of remotes) void site.events((event, data) => deps.events.forward(event, data))

  /** Sorts backend names into those of this nuthatch and those of each site. None given means all. */
  function sites(names: string[]): { local: string[] | null; remote: { site: RemoteSite; names: string[] }[] } {
    if (names.length === 0) return { local: deps.backends.length > 0 ? [] : null, remote: remotes.map((site) => ({ site, names: [] })) }
    const local: string[] = []
    const remote = new Map<RemoteSite, string[]>()
    for (const name of names) {
      const site = remotes.find((r) => r.owns(name))
      if (site) remote.set(site, [...(remote.get(site) ?? []), name])
      else local.push(name)
    }
    return { local: local.length > 0 ? local : null, remote: [...remote].map(([site, names]) => ({ site, names })) }
  }

  const why = (err: unknown) => (err instanceof Error ? err.message : String(err))

  app.onError((err, c) => {
    if (err instanceof Forbidden) return c.json({ error: err.message }, 403)
    if (err instanceof Refused) return c.json({ error: err.message }, 400)
    if (err instanceof Conflict) return c.json({ error: err.message }, 409)
    if (err instanceof Unverified) return c.json({ error: err.message, output: err.output }, 422)
    // What a site answered goes on as it was.
    if (err instanceof RemoteError) return c.json({ ...err.detail, error: err.message }, err.status as 400)
    if (err instanceof SyntaxError) return c.json({ error: 'the body is not JSON' }, 400)
    console.error(err)
    return c.json({ error: 'nuthatch failed on this request; see its log' }, 500)
  })

  // No request needs more; a larger one is not read at all. A dashboard
  // carries its diagrams' drawings, which may come in as draw.io wrote them.
  const small = bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: 'the body is larger than 1 MB' }, 413) })
  const dashboard = bodyLimit({ maxSize: 4 * 1024 * 1024, onError: (c) => c.json({ error: 'a dashboard is at most 4 MB as sent' }, 413) })
  app.use('/api/*', (c, next) => (c.req.path === '/api/v1/dashboards' || c.req.path.startsWith('/api/v1/dashboards/') ? dashboard(c, next) : small(c, next)))
  // A machine asking to join says its name and system: a few words.
  app.use('/agent/join/*', bodyLimit({ maxSize: 4096, onError: (c) => c.text('too long\n', 413) }))

  async function body(c: Context): Promise<Record<string, unknown>> {
    const parsed: unknown = await c.req.json()
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Refused('the body is a JSON object')
    return parsed as Record<string, unknown>
  }

  // An app served from elsewhere, such as the phone app, may call the API
  // when its origin is listed. It gets no cookie: it logs in for a token.
  app.use('/api/*', async (c, next) => {
    const origin = c.req.header('origin')
    const allowed = origin !== undefined && (deps.appOrigins ?? []).includes(origin)
    if (allowed) {
      c.header('Access-Control-Allow-Origin', origin)
      c.header('Vary', 'Origin')
    }
    if (c.req.method === 'OPTIONS') {
      if (!allowed) return c.body(null, 403)
      c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE')
      c.header('Access-Control-Max-Age', '600')
      return c.body(null, 204)
    }
    return next()
  })

  // Before anyone is known.
  app.post('/api/v1/login', async (c) => {
    if (!deps.htpasswd) return c.json({ error: 'nobody logs in here: dev_user is set' }, 400)
    const { user, password, token: device } = await body(c)
    let address = 'unknown'
    try {
      address = getConnInfo(c).remote.address ?? 'unknown'
    } catch {
      // Not asked over a socket (a test).
    }
    // Behind a proxy every request comes from the proxy: counting failures
    // by that address would let anyone's five wrong passwords lock all
    // out. The client is then the last address the proxy wrote into
    // X-Forwarded-For, and without one failures count by user only.
    let client: string | undefined = address
    // On nuthatch's own TLS nobody stands between: no proxy's header.
    const direct = (c.env as { incoming?: { socket?: { encrypted?: boolean } } } | undefined)?.incoming?.socket?.encrypted === true
    if ((deps.behindProxy ?? deps.cookieSecure) && !direct) {
      const last = (c.req.header('X-Forwarded-For') ?? '').split(',').pop()?.trim() ?? ''
      client = /^[0-9A-Fa-f:.]{2,45}$/.test(last) ? last : undefined
      if (client !== undefined) address = client
    }
    const keys = [`user:${String(user)}`, ...(client === undefined ? [] : [`addr:${client}`])]
    if (deps.limiter.blocked(keys)) return c.json({ error: 'too many failed logins; wait five minutes' }, 429)
    if (!userName(user) || typeof password !== 'string' || !(await deps.htpasswd.check(user, password))) {
      deps.limiter.failed(keys)
      deps.store.audit(String(user).slice(0, 128), '', 'login failed', address)
      return c.json({ error: 'wrong user or password' }, 401)
    }
    deps.limiter.succeeded(keys[0] ?? '')
    if (typeof device === 'string') {
      // For an app: a token of its own in place of a session's cookie.
      // eslint-disable-next-line no-control-regex
      const name = device.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64) || 'app'
      const made = deps.store.newToken(user, name)
      deps.store.audit(user, '', 'login for a token', `${name} from ${address}`)
      return c.json({ user, token: made.token, id: made.id })
    }
    const { cookie, session } = deps.store.newSession(user)
    deps.store.audit(user, '', 'login', address)
    c.header('Set-Cookie', sessionCookie(cookie))
    return c.json({ user: session.user, csrf: session.csrf })
  })

  function sessionCookie(cookie: string): string {
    return `${COOKIE}=${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800${deps.cookieSecure ? '; Secure' : ''}`
  }

  /**
   * Who a proxy in front says a request is from: a listed tailnet login
   * through tailscale serve, or the user [proxy_login]'s proxy names
   * along with its secret.
   */
  function proxied(c: Context): { user: string; by: string; tailnet: boolean; detail: string } | undefined {
    const login = c.req.header('tailscale-user-login')?.trim().toLowerCase()
    const tailnet = login ? deps.tailscaleUsers?.get(login) : undefined
    if (tailnet !== undefined) return { user: tailnet, by: 'Tailscale', tailnet: true, detail: c.req.header('tailscale-user-login')?.slice(0, 128) ?? '' }
    if (deps.proxyLogin !== undefined) {
      const user = proxiedUser(deps.proxyLogin, (name) => c.req.header(name))
      if (userName(user)) return { user, by: deps.proxyLogin.name, tailnet: false, detail: deps.proxyLogin.name }
    }
    return undefined
  }

  /** by_proxy (and by_tailnet), when the proxy in front is who this user is by. */
  function signedInBy(c: Context, user: string): { by_tailnet: boolean; by_proxy?: string } {
    const by = proxied(c)
    return by?.user === user ? { by_tailnet: by.tailnet, by_proxy: by.by } : { by_tailnet: false }
  }

  // Finds out who a request is from: an API token, a session's cookie, or
  // the dev user. A request that changes something and comes with a cookie
  // must also carry the session's CSRF value in a header, which a page of
  // another site cannot read or send.
  app.use('/api/*', async (c, next) => {
    let identity: Identity | undefined
    const bearer = c.req.header('authorization')?.match(/^Bearer (.+)$/)?.[1]
    const peerKey = c.req.header('authorization')?.match(/^Peer (.+)$/)?.[1]
    const cookie = getCookie(c, COOKIE)
    if (peerKey !== undefined) {
      // Another nuthatch, with the key it was given, for one of its users.
      const hash = createHash('sha256').update(peerKey.trim()).digest()
      const peer = deps.peers?.find((p) => timingSafeEqual(Buffer.from(p.keyHash, 'hex'), hash))
      let user: string | undefined
      try {
        user = decodeURIComponent(c.req.header('x-nuthatch-user') ?? '')
      } catch {
        user = undefined
      }
      if (peer && userName(user)) identity = { user, peer }
      const path = c.req.path
      const passedOn = ['/api/v1/session', '/api/v1/query', '/api/v1/stats', '/api/v1/command', '/api/v1/events', '/api/v1/graph'].includes(path) || path.startsWith('/api/v1/config/')
      if (identity && !passedOn) return c.json({ error: 'not for another nuthatch' }, 403)
    } else if (bearer !== undefined) {
      const token = deps.store.token(bearer.trim())
      if (token !== null) identity = { user: token.user, token: token.name, ...(token.readOnly ? { readOnly: true } : {}) }
    } else if (cookie !== undefined) {
      const session = deps.store.session(cookie)
      if (session) identity = { user: session.user, cookie, csrf: session.csrf }
    } else if (deps.devUser !== undefined) {
      identity = { user: deps.devUser }
    }
    // Through tailscale serve, a listed tailnet login needs no password, nor
    // does a user [proxy_login]'s proxy names: they get a session as a
    // login would, so the CSRF value guards what changes things as it does
    // after a login (the proxy's word comes with every request from the
    // browser, as a cookie does). A session of someone else is ended first.
    const byProxy = peerKey === undefined && bearer === undefined ? proxied(c) : undefined
    if (byProxy !== undefined && identity?.user !== byProxy.user) {
      if (identity?.cookie !== undefined) deps.store.endSession(identity.cookie)
      const made = deps.store.newSession(byProxy.user)
      deps.store.audit(byProxy.user, '', byProxy.tailnet ? 'login by tailnet identity' : 'login by proxy', byProxy.detail)
      c.header('Set-Cookie', sessionCookie(made.cookie))
      identity = { user: byProxy.user, cookie: made.cookie, csrf: made.session.csrf }
    }
    if (!identity) return c.json({ error: 'log in first' }, 401)
    if (identity.readOnly && !READ_ONLY_ROUTES.has(`${c.req.method} ${c.req.path}`)) return c.json({ error: 'a read-only token reads the engines only' }, 403)
    const changes = c.req.method !== 'GET' && c.req.method !== 'HEAD'
    // What changes something is sent as JSON, which a page of another
    // site cannot send here without asking first (and is then refused):
    // it matters where no session's value is asked for, as with dev_user.
    const sends = Number(c.req.header('Content-Length') ?? 0) > 0 || c.req.header('Transfer-Encoding') !== undefined
    if (changes && sends && !(c.req.header('Content-Type') ?? '').toLowerCase().startsWith('application/json')) {
      return c.json({ error: 'what changes something is sent as application/json' }, 415)
    }
    if (changes && identity.csrf !== undefined && c.req.header(CSRF_HEADER) !== identity.csrf) {
      return c.json({ error: `the header ${CSRF_HEADER} is missing or wrong` }, 403)
    }
    c.set('identity', identity)
    return next()
  })

  app.post('/api/v1/logout', (c) => {
    const { cookie } = c.get('identity')
    if (cookie !== undefined) deps.store.endSession(cookie)
    c.header('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`)
    return c.json({})
  })

  // Who is logged in, what they may do, and how the backends are.
  app.get('/api/v1/session', async (c) => {
    const identity = c.get('identity')
    const { roles, canSubmit } = await who(identity.user)
    const system = roles.has('system_information')
    const backends: BackendStatus[] = await Promise.all(
      deps.backends.map(async (backend): Promise<BackendStatus> => {
        const limits_users = await backend.enforcesAuth()
        try {
          const [row] = await backend.query('GET status\nColumns: program_version livestatus_version program_start')
          const versions = system ? { program_version: row?.[0] as string, livestatus_version: row?.[1] as string, program_start: row?.[2] as number } : {}
          return { name: backend.name, ok: true, limits_users, ...versions }
        } catch (err) {
          return { name: backend.name, ok: false, limits_users, error: system && err instanceof Error ? err.message : 'not answering' }
        }
      }),
    )
    const configBackends = roles.has('config_edit') ? [...(deps.config?.keys() ?? [])] : []
    // The roles shown are for the interface to know what to offer: what
    // the user has here or at any site, and read-only when nowhere more.
    // What a user may do at a site is decided there.
    const held = new Set<Role>(roles)
    const readOnly = deps.backends.length > 0 ? [roles.has('read_only')] : []
    for (const site of remotes) {
      try {
        const theirs = await site.session(identity.user)
        for (const role of theirs.roles) held.add(role)
        readOnly.push(theirs.roles.includes('read_only'))
        backends.push(...theirs.backends)
        Object.assign(canSubmit, theirs.canSubmit)
        configBackends.push(...theirs.configBackends)
      } catch (err) {
        backends.push({ name: site.name, ok: false, limits_users: true, error: why(err) })
      }
    }
    const answer: SessionAnswer = {
      user: identity.user,
      roles: ROLES.filter((role) => (role === 'read_only' ? readOnly.length > 0 && readOnly.every(Boolean) : held.has(role))),
      can_submit_commands: canSubmit,
      csrf: identity.csrf ?? null,
      ...signedInBy(c, identity.user),
      version: VERSION,
      commands: COMMAND_NAMES,
      tables: TABLES,
      backends,
      config_backends: configBackends,
      agent_backends: roles.has('config_edit') && deps.agentBin ? [...(deps.agents?.keys() ?? [])] : [],
      ...assistantFor(identity, roles),
      ...startOf(identity.user),
    }
    return c.json(answer)
  })

  // The dashboard a user starts on: their own choice, else the site's
  // (config_edit sets it), when they may see it; else the overview. And the
  // last one they opened, for Dashboards in the menu.
  function startOf(user: string): { start?: { id: number; mine: boolean }; site_start?: number; last_dashboard?: number } {
    const read = (who: string) => {
      const id = Number(deps.store.pref(who, 'start') ?? '')
      return Number.isInteger(id) && id > 0 ? id : undefined
    }
    const mine = read(user)
    const site = read('')
    const id = [mine, site].find((d) => d !== undefined && deps.store.dashboard(user, d))
    const last = Number(deps.store.pref(user, 'last-dashboard') ?? '')
    const seen = Number.isInteger(last) && last > 0 && deps.store.dashboard(user, last) ? last : undefined
    return { ...(id ? { start: { id, mine: id === mine } } : {}), ...(site ? { site_start: site } : {}), ...(seen ? { last_dashboard: seen } : {}) }
  }

  app.put('/api/v1/start', async (c) => {
    const { user, peer } = c.get('identity')
    if (peer) throw new Forbidden('the start dashboard is chosen at its own site')
    const { dashboard, everyone } = (await body(c)) as { dashboard?: unknown; everyone?: unknown }
    if (dashboard !== null && !(Number.isInteger(dashboard) && (dashboard as number) > 0)) throw new Refused('a dashboard, or null')
    const id = dashboard as number | null
    const row = id === null ? null : deps.store.dashboard(user, id)
    if (id !== null && !row) throw new Refused('no such dashboard')
    if (everyone === true) {
      if (!(await who(user)).roles.has('config_edit')) throw new Forbidden('the start dashboard for everyone is for the role config_edit')
      if (row && !row.shared) throw new Refused('a shared dashboard, which everyone may see')
      deps.store.setPref('', 'start', id === null ? '' : String(id))
      deps.store.audit(user, '', 'start dashboard', id === null ? 'none for everyone' : `${row?.title ?? id} for everyone`)
    } else {
      deps.store.setPref(user, 'start', id === null ? '' : String(id))
    }
    return c.json(startOf(user))
  })

  app.get('/api/v1/tokens', (c) => c.json(deps.store.tokens(c.get('identity').user)))

  app.post('/api/v1/tokens', async (c) => {
    const identity = c.get('identity')
    // A token is made by someone who logged in, not with another token.
    if (identity.cookie === undefined && deps.devUser === undefined) return c.json({ error: 'log in with a password to make a token' }, 403)
    // eslint-disable-next-line no-control-regex
    const sent = await body(c)
    const name = String(sent.name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64)
    const readOnly = sent.read_only === true
    const made = deps.store.newToken(identity.user, name, readOnly)
    deps.store.audit(identity.user, '', 'token made', readOnly ? `${name} (read-only)` : name)
    return c.json({ id: made.id, name, token: made.token, read_only: readOnly })
  })

  app.delete('/api/v1/tokens/:id', (c) => {
    const { user } = c.get('identity')
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || !deps.store.deleteToken(user, id)) return c.json({ error: 'no such token' }, 404)
    deps.store.audit(user, '', 'token deleted', String(id))
    return c.json({})
  })

  app.get('/api/v1/prefs/:key', (c) => {
    const text = deps.store.pref(c.get('identity').user, c.req.param('key'))
    // Some are kept as plain text (the start dashboard, the last one opened).
    let value: unknown = null
    try {
      value = text === null || text === '' ? null : JSON.parse(text)
    } catch {
      value = text
    }
    return c.json(value)
  })

  app.put('/api/v1/prefs/:key', async (c) => {
    const key = c.req.param('key')
    const text = JSON.stringify(await c.req.json())
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(key) || text.length > 256 * 1024) {
      return c.json({ error: 'a preference has a short plain name and at most 256 kB' }, 400)
    }
    deps.store.setPref(c.get('identity').user, key, text)
    return c.json({})
  })

  /** The names a request gave under `backends`. */
  function named(sent: Record<string, unknown>): string[] {
    const names = sent.backends ?? []
    if (!Array.isArray(names) || names.some((n) => typeof n !== 'string')) throw new Refused('backends is a list of names')
    return names as string[]
  }

  /**
   * Asks this nuthatch's own backends and each site, and gives all the
   * answers. A part that failed is an error under its name, unless
   * nothing else was asked: then the failure is the answer.
   */
  async function everywhere<T extends { errors: Record<string, string> }>(
    user: string,
    sent: Record<string, unknown>,
    path: string,
    here: (names: string[]) => Promise<T>,
    empty: () => T,
  ): Promise<T[]> {
    const { local, remote } = sites(named(sent))
    const asks: Promise<T>[] = []
    const failed = (names: string[], err: unknown): T => ({ ...empty(), errors: Object.fromEntries(names.map((n) => [n, why(err)])) })
    if (local !== null) {
      asks.push(remote.length === 0 ? here(local) : here(local).catch((err) => failed(local.length > 0 ? local : deps.backends.map((b) => b.name), err)))
    }
    for (const { site, names } of remote) {
      const ask = site.ask<T>(user, path, sent, names)
      asks.push(local === null && remote.length === 1 ? ask : ask.catch((err) => failed(names.length > 0 ? names : [site.name], err)))
    }
    return Promise.all(asks)
  }

  app.post('/api/v1/query', async (c) => c.json(await queryAs(c.get('identity').user, await body(c), c.get('identity').readOnly)))

  /** The rows of a query, as the user sees them, here and at each site. */
  async function queryAs(user: string, sent: Record<string, unknown>, readOnly = false): Promise<QueryAnswer> {
    if (readOnly) withoutSecrets(sent)
    const { roles } = await who(user)
    if (remotes.length === 0) return rows(deps.backends, user, roles, sent)
    // Each part gives its first rows; the page is cut from all of them.
    const offset = typeof sent.offset === 'number' && Number.isInteger(sent.offset) && sent.offset > 0 ? sent.offset : 0
    const limit = typeof sent.limit === 'number' && Number.isInteger(sent.limit) && sent.limit >= 0 ? sent.limit : undefined
    const sort = (Array.isArray(sent.sort) ? sent.sort : []).filter((k): k is { column: string; desc?: boolean } => typeof k?.column === 'string')
    const top = { ...sent, offset: 0, limit: limit === undefined ? undefined : offset + limit }
    const parts = await everywhere<QueryAnswer>(user, top, '/api/v1/query', (names) => rows(deps.backends, user, roles, { ...top, backends: names }), () => ({ rows: [], total: 0, errors: {} }))
    return combine(parts, sort, offset, limit)
  }

  app.post('/api/v1/stats', async (c) => {
    const { user, readOnly } = c.get('identity')
    const sent = await body(c)
    if (readOnly) withoutSecrets(sent)
    const { roles } = await who(user)
    if (remotes.length === 0) return c.json(await stats(deps.backends, user, roles, sent))
    const parts = await everywhere<StatsAnswer>(user, sent, '/api/v1/stats', (names) => stats(deps.backends, user, roles, { ...sent, backends: names }), () => ({ groups: [], by_backend: {}, errors: {} }))
    // How each number is merged follows from the lines, whoever asks.
    const lines = Array.isArray(sent.headers) ? sent.headers.filter((h): h is string => typeof h === 'string') : []
    const everything = new Set<Role>(['configuration_information'])
    return c.json(combineStats(parts, checkHeaders(lines, true, everything)))
  })

  /** Why the user may not send a command about this, or nothing when they may. */
  async function commandRefusal(user: string, backend: Backend, target: Target): Promise<string | undefined> {
    const { roles, canSubmit } = await who(user)
    const byRole = roles.has('all_host_commands') || (isService(target) && roles.has('all_service_commands'))
    if (roles.has('read_only')) return 'this user is read-only'
    if (byRole) return undefined
    if (canSubmit[backend.name] !== true) return 'this user is not a contact that may send commands (can_submit_commands)'
    if (!(await backend.enforcesAuth())) return 'this backend does not limit what a user sees (AuthUser); commands need the role all_host_commands here'
    if (!(await sees(backend, user, target))) return "not one of this user's hosts or services"
    return undefined
  }

  /**
   * An action the assistant proposes to the user, checked before it is
   * shown: each object is there for them, and they may send it. A site
   * reached through its nuthatch decides that when the card is applied.
   */
  async function proposable(user: string, readOnly: boolean, action: AssistantAction): Promise<void> {
    if (readOnly) throw new Refused('this login may only read')
    if ((await who(user)).roles.has('read_only')) throw new Refused('this user is read-only')
    const backend = deps.backends.find((b) => b.name === action.backend)
    if (!backend && !remotes.some((r) => r.owns(action.backend))) throw new Refused(`no backend '${action.backend}'`)
    const hosts = action.targets.filter((t) => t.service === undefined)
    const services = action.targets.filter((t) => t.service !== undefined)
    const missing: string[] = []
    // A backend that did not answer is no proof the object is not there.
    const failed = (found: QueryAnswer) => {
      const why = Object.values(found.errors)[0]
      if (why !== undefined) throw new Refused(`${action.backend}: ${why}`)
    }
    if (hosts.length > 0) {
      const headers = hosts.map((t) => `Filter: name = ${t.host}`)
      if (hosts.length > 1) headers.push(`Or: ${hosts.length}`)
      const found = await queryAs(user, { table: 'hosts', columns: ['name'], headers, backends: [action.backend], limit: 100 })
      failed(found)
      const there = new Set(found.rows.map((r) => String(r.name)))
      for (const t of hosts) if (!there.has(t.host)) missing.push(t.host)
    }
    if (services.length > 0) {
      const headers = services.flatMap((t) => [`Filter: host_name = ${t.host}`, `Filter: description = ${t.service}`, 'And: 2'])
      if (services.length > 1) headers.push(`Or: ${services.length}`)
      const found = await queryAs(user, { table: 'services', columns: ['host_name', 'description'], headers, backends: [action.backend], limit: 100 })
      failed(found)
      const there = new Set(found.rows.map((r) => `${String(r.host_name)}\0${String(r.description)}`))
      for (const t of services) if (!there.has(`${t.host}\0${t.service}`)) missing.push(`${t.host} / ${t.service}`)
    }
    if (missing.length > 0) throw new Refused(`not found on ${action.backend}, or not shown to this user: ${missing.join(', ')}`)
    if (backend) {
      for (const t of action.targets) {
        const target: Target = t.service === undefined ? { kind: 'host', host: t.host } : { kind: 'service', host: t.host, service: t.service }
        const refusal = await commandRefusal(user, backend, target)
        if (refusal !== undefined) throw new Refused(`${t.service === undefined ? t.host : `${t.host} / ${t.service}`}: ${refusal}`)
      }
    }
    // Each card shown, so that commands marked as applied from one can be
    // matched to it: the mark itself is the browser's word.
    const names = action.targets.map((t) => (t.service === undefined ? t.host : `${t.host}/${t.service}`)).join(', ')
    const extra = action.action === 'downtime' ? `, ${action.hours} h` : ''
    deps.store.audit(user, action.backend, 'assistant proposed', `${action.action} ${names}${extra}${action.comment !== undefined ? `: ${action.comment}` : ''}`.slice(0, 2000))
  }

  /**
   * Whether the user, as a contact, sees what a command is about: asked of
   * the engine with `AuthUser`, the way the lists are.
   */
  async function sees(backend: Backend, user: string, target: Target): Promise<boolean> {
    const auth = `AuthUser: ${user}`
    let request: string
    switch (target.kind) {
      case 'host':
        request = `GET hosts\nFilter: name = ${target.host}\n${auth}\nStats: state >= 0`
        break
      case 'service':
        request = `GET services\nFilter: host_name = ${target.host}\nFilter: description = ${target.service}\n${auth}\nStats: state >= 0`
        break
      default:
        request = `GET ${target.kind}s\nFilter: id = ${target.id}\nFilter: is_service = ${target.service ? 1 : 0}\n${auth}\nStats: id >= 0`
    }
    try {
      return (await backend.query(request))[0]?.[0] === 1
    } catch {
      return false
    }
  }

  /**
   * A downtime for every host, or every service, whose name fits: the
   * engine is asked which those are, as the user where the user's rights
   * are a contact's, and each gets the usual command. With `dry_run`,
   * only which they are.
   */
  app.post('/api/v1/downtime-many', async (c) => {
    const { user, peer } = c.get('identity')
    const sent = await body(c)
    if (peer?.readOnly) return c.json({ error: `${peer.name} may only read here` }, 403)
    const backend = deps.backends.find((b) => b.name === sent.backend)
    if (!backend) throw new Refused(`a downtime for many is set at the nuthatch of the site itself; there is no backend '${String(sent.backend)}' here`)
    const pattern = (value: unknown, what: string, needed: boolean): string => {
      const text = typeof value === 'string' ? value.trim() : ''
      if (text === '' && !needed) return ''
      if (!/^[A-Za-z0-9@*?][A-Za-z0-9 _.:*?@+-]{0,62}$/.test(text)) throw new Refused(`${what}: a name, with * for any run of characters and ? for any one`)
      return text
    }
    const hosts = pattern(sent.hosts, 'hosts', true)
    const services = pattern(sent.services, 'services', false)
    const [start, end] = [Number(sent.start), Number(sent.end)]
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || end <= now()) throw new Refused('a downtime ends after it starts, and not in the past')
    const comment = typeof sent.comment === 'string' && sent.comment.trim() !== '' ? sent.comment.trim() : 'downtime'
    const { roles, canSubmit } = await who(user)
    const byRole = roles.has('all_host_commands') || (services !== '' && roles.has('all_service_commands'))
    let refusal: string | undefined
    if (roles.has('read_only')) refusal = 'this user is read-only'
    else if (byRole) refusal = undefined
    else if (canSubmit[backend.name] !== true) refusal = 'this user is not a contact that may send commands (can_submit_commands)'
    else if (!(await backend.enforcesAuth())) refusal = 'this backend does not limit what a user sees (AuthUser); commands need the role all_host_commands here'
    if (refusal !== undefined) {
      deps.store.audit(user, backend.name, 'command refused', `downtime for ${hosts}/${services}: ${refusal}`)
      return c.json({ error: refusal }, 403)
    }
    // A pattern as a regular expression that is the whole name.
    const whole = (glob: string) => `^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`
    const lines = [services === '' ? 'GET hosts\nColumns: name' : 'GET services\nColumns: host_name description']
    if (hosts.startsWith('@')) lines.push(`Filter: ${services === '' ? 'groups' : 'host_groups'} >= ${hosts.slice(1)}`)
    else lines.push(`Filter: ${services === '' ? 'name' : 'host_name'} ~ ${whole(hosts)}`)
    if (services !== '') lines.push(`Filter: description ~ ${whole(services)}`)
    // By a contact's rights: only what the engine shows that contact.
    if (!byRole) lines.push(`AuthUser: ${user}`)
    lines.push(`Limit: ${MANY + 1}`)
    const found = await backend.query(lines.join('\n'))
    if (found.length > MANY) throw new Refused(`more than ${MANY} fit; narrow it`)
    const matches = found.map((row) => row.map(String)).sort((a, b) => a.join('/').localeCompare(b.join('/')))
    if (sent.dry_run === true) return c.json({ matches })
    const what = `${hosts}${services === '' ? '' : `/${services}`}, ${start} to ${end}: ${comment}`
    let done = 0
    try {
      for (const match of matches) {
        const name = services === '' ? 'SCHEDULE_HOST_DOWNTIME' : 'SCHEDULE_SVC_DOWNTIME'
        const checked = checkCommand(name, [...match, String(start), String(end), '1', '0', '0', '', comment], user, now())
        await backend.command(checked.line)
        done++
      }
    } catch (err) {
      // Some are set and some not: the audit log says how far it got.
      deps.store.audit(user, backend.name, 'command failed', `downtime for ${done} of ${matches.length} that fit ${what}; then ${err instanceof Error ? err.message : String(err)}`.slice(0, 500))
      throw err
    }
    deps.store.audit(user, backend.name, 'command', `downtime for ${matches.length} that fit ${what}`.slice(0, 500))
    return c.json({ matches })
  })

  /**
   * The members of a service that stands for others (`checkd:aggregate`),
   * each with its state, as far as the user sees them.
   */
  app.get('/api/v1/aggregate/:backend', async (c) => {
    const { user } = c.get('identity')
    const backend = deps.backends.find((b) => b.name === c.req.param('backend'))
    const [host, service] = [c.req.query('host') ?? '', c.req.query('service') ?? '']
    if (!backend || /[\n\r]/.test(host + service) || host === '' || service === '') return c.json({ aggregate: false })
    const { roles } = await who(user)
    const how = access('services', roles)
    if (how.kind === 'limited' && !(await sees(backend, user, { kind: 'service', host, service }))) throw new Forbidden("not one of this user's services")
    const [row] = await backend.query(`GET services\nColumns: check_command\nFilter: host_name = ${host}\nFilter: description = ${service}`)
    const [name = '', ...args] = String(row?.[0] ?? '').split('!')
    if (/[\n\r]/.test(name) || name === '') return c.json({ aggregate: false })
    const [command] = await backend.query(`GET commands\nColumns: line\nFilter: name = ${name}`)
    const line = String(command?.[0] ?? '').replace(/\$ARG(\d+)\$/g, (_, n: string) => args[Number(n) - 1] ?? '').trim()
    if (!line.startsWith('checkd:aggregate')) return c.json({ aggregate: false })
    const words = [...line.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '').slice(1)
    const min = words[0] === '--min' ? words[1] : undefined
    const patterns = (min === undefined ? words : words.slice(2)).slice(0, 40)
    const whole = (glob: string) => `^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`
    const members: { host: string; service?: string; state: number; checked: boolean }[] = []
    for (const pattern of patterns) {
      if (/[\n\r]/.test(pattern)) continue
      const [hosts = '', services = ''] = pattern.split(/\/(.*)/s)
      const hostFilter = hosts.startsWith('@') ? `Filter: ${services ? 'host_groups' : 'groups'} >= ${hosts.slice(1)}` : `Filter: ${services ? 'host_name' : 'name'} ~ ${whole(hosts)}`
      const request = services
        ? `GET services\nColumns: host_name description state has_been_checked\n${hostFilter}\nFilter: description ~ ${whole(services)}\n${limits('services', how, user)}Limit: 200`
        : `GET hosts\nColumns: name state has_been_checked\n${hostFilter}\n${limits('hosts', access('hosts', roles), user)}Limit: 200`
      for (const r of await backend.query(request)) {
        const member = services
          ? { host: String(r[0]), service: String(r[1]), state: Number(r[2]), checked: r[3] === 1 }
          : { host: String(r[0]), state: Number(r[1]), checked: r[2] === 1 }
        if (member.host === host && member.service === service) continue
        if (!members.some((m) => m.host === member.host && m.service === member.service)) members.push(member)
      }
    }
    return c.json({ aggregate: true, ...(min ? { min } : {}), members })
  })

  /** The services that take passive results, for those who may see the config. */
  app.get('/api/v1/passive', async (c) => {
    const { user } = c.get('identity')
    const { roles } = await who(user)
    if (!roles.has('config_edit') && !roles.has('configuration_information')) throw new Forbidden('needs the role config_edit or configuration_information')
    const out: { backend: string; host: string; service: string; state: number; last: number; output: string }[] = []
    for (const backend of deps.backends) {
      try {
        const found = await backend.query('GET services\nColumns: host_name description state last_check plugin_output\nFilter: custom_variable_names >= CHECKD_PASSIVE_TOKEN')
        for (const r of found) out.push({ backend: backend.name, host: String(r[0]), service: String(r[1]), state: Number(r[2]), last: Number(r[3]) || 0, output: String(r[4] ?? '') })
      } catch {
        // A backend that does not answer has none to show.
      }
    }
    return c.json({ services: out.sort((a, b) => a.host.localeCompare(b.host) || a.service.localeCompare(b.service)) })
  })

  /**
   * How a service takes passive results, for those who may see the
   * engine's config: the token is all a caller needs.
   */
  app.get('/api/v1/passive-info/:backend', async (c) => {
    const { user } = c.get('identity')
    const { roles } = await who(user)
    if (!roles.has('config_edit') && !roles.has('configuration_information')) throw new Forbidden('how a service takes passive results is shown to those who see the config')
    const backend = deps.backends.find((b) => b.name === c.req.param('backend'))
    const [host, service] = [c.req.query('host') ?? '', c.req.query('service') ?? '']
    if (!backend || /[\n\r]/.test(host + service) || host === '' || service === '') return c.json({ takes: false })
    const found = await backend.query(
      `GET services\nColumns: custom_variable_names custom_variable_values last_check\nFilter: host_name = ${host}\nFilter: description = ${service}`,
    )
    const [names, values, last] = (found[0] ?? []) as [unknown, unknown, unknown]
    const variable = (name: string) => (Array.isArray(names) && Array.isArray(values) ? values[names.indexOf(name)] : undefined)
    const token = names instanceof Array && names.includes('CHECKD_PASSIVE_TOKEN') ? String(variable('CHECKD_PASSIVE_TOKEN')) : undefined
    if (token === undefined) return c.json({ takes: false })
    // Within how long a result is expected is the service's freshness
    // threshold, which Livestatus does not give: known for a service
    // nuthatch keeps.
    let every = 0
    const admin = deps.config?.get(backend.name)
    if (admin) {
      try {
        every = (await admin.state()).hosts.find((h) => h.name === host)?.services.find((s) => s.description === service)?.passive?.every ?? 0
      } catch {
        // Then it is not said.
      }
    }
    const base = deps.httpUrls?.get(backend.name)
    return c.json({
      takes: true,
      path: `/api/v1/passive/${token}`,
      ...(base ? { url: `${base.replace(/\/+$/, '')}/api/v1/passive/${token}` } : {}),
      ...(Number.isFinite(every) && every > 0 ? { every } : {}),
      last: Number(last) || 0,
    })
  })

  app.post('/api/v1/command', async (c) => {
    const { user, peer } = c.get('identity')
    const sent = await body(c)
    if (peer?.readOnly) return c.json({ error: `${peer.name} may only read here` }, 403)
    // Applied from a card the assistant proposed: said in the audit log.
    if (sent.via !== undefined && sent.via !== 'assistant') throw new Refused("via is 'assistant' or left out")
    const via = sent.via === 'assistant' ? ' (proposed by the assistant)' : ''
    const site = remotes.find((r) => typeof sent.backend === 'string' && r.owns(sent.backend))
    if (site) {
      // The site decides, and keeps its own record of it.
      const line = `${`${String(sent.command)};${Array.isArray(sent.args) ? sent.args.join(';') : ''}`.slice(0, 500)}${via}`
      try {
        await site.session(user)
        const passed = await site.call(user, 'POST', '/api/v1/command', { ...sent, backend: site.theirs(sent.backend as string) ?? sent.backend })
        deps.store.audit(user, String(sent.backend), 'command passed on', line)
        return c.json(passed)
      } catch (err) {
        deps.store.audit(user, String(sent.backend), 'command refused', `${line}: ${why(err)}`)
        throw err
      }
    }
    const backend = deps.backends.find((b) => b.name === sent.backend)
    if (!backend) return c.json({ error: `no backend '${String(sent.backend)}'` }, 400)
    if (typeof sent.command !== 'string' || !Array.isArray(sent.args) || sent.args.some((a) => typeof a !== 'string')) {
      throw new Refused('a command has a name and a list of arguments, as texts')
    }
    const checked = checkCommand(sent.command, sent.args as string[], user, now())
    const refusal = await commandRefusal(user, backend, checked.target)
    if (refusal !== undefined) {
      deps.store.audit(user, backend.name, 'command refused', `${checked.line}${via}: ${refusal}`)
      return c.json({ error: refusal }, 403)
    }
    try {
      await backend.command(checked.line)
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 502)
    }
    deps.store.audit(user, backend.name, 'command', `${checked.line}${peer ? ` (through ${peer.name})` : ''}${via}`)
    if (/^SCHEDULE_(FORCED_)?(HOST|SVC|HOST_SVC)_CHECKS?$/.test(sent.command)) deps.events.expectCheck(backend.name)
    return c.json({ sent: checked.line })
  })

  app.get('/api/v1/audit', async (c) => {
    if (!(await who(c.get('identity').user)).roles.has('system_information')) {
      return c.json({ error: 'the audit log needs the role system_information' }, 403)
    }
    return c.json(deps.store.auditTail(500))
  })

  // Dashboards: the user's own, and those shared with everyone.
  app.get('/api/v1/dashboards', (c) => c.json(deps.store.dashboards(c.get('identity').user).map(fromRow)))

  app.get('/api/v1/dashboards/:id', (c) => {
    const { user } = c.get('identity')
    const row = deps.store.dashboard(user, Number(c.req.param('id')))
    if (!row) return c.json({ error: 'no such dashboard' }, 404)
    // The last one each user opened: where Dashboards in the menu leads. Not
    // one a wall turns to (seen=0): that is the wall's, not where they were.
    if (c.req.query('seen') !== '0' && deps.store.pref(user, 'last-dashboard') !== String(row.id)) deps.store.setPref(user, 'last-dashboard', String(row.id))
    return c.json(fromRow(row))
  })

  app.post('/api/v1/dashboards', async (c) => {
    const { user } = c.get('identity')
    const draft = checkDraft(await body(c))
    if (deps.store.dashboards(user).filter((d) => d.owner === user).length >= 100) throw new Refused('a user keeps at most 100 dashboards')
    const id = deps.store.newDashboard(user, draft.title, draft.shared, bodyOf(draft))
    deps.store.audit(user, '', 'dashboard made', `${id} ${draft.title}`.slice(0, 200))
    const row = deps.store.dashboard(user, id)
    return row ? c.json(fromRow(row)) : c.json({ error: 'not kept' }, 500)
  })

  app.put('/api/v1/dashboards/:id', async (c) => {
    const { user } = c.get('identity')
    const id = Number(c.req.param('id'))
    const draft = checkDraft(await body(c))
    // Its owner, or anyone for a shared one but a read-only user.
    const was = Number.isInteger(id) ? deps.store.dashboard(user, id) : null
    if (was && was.owner !== user && (await who(user)).roles.has('read_only')) throw new Forbidden('this user is read-only: only its own dashboards')
    if (!was || !deps.store.saveDashboard(user, id, draft.title, draft.shared, bodyOf(draft))) {
      return c.json({ error: 'not found' }, 404)
    }
    deps.store.audit(user, '', 'dashboard changed', `${id} ${draft.title}${was.owner !== user ? ` (of ${was.owner})` : ''}`.slice(0, 200))
    const row = deps.store.dashboard(user, id)
    return row ? c.json(fromRow(row)) : c.json({ error: 'not kept' }, 500)
  })

  // A diagram's picture is made once for each version of its dashboard (reading and drawing
  // it is the costly part), and each request colours a copy.
  const pictures = new Map<string, Prepared>()
  const preparedDiagram = (board: number, at: number, updated: number, drawing: string): Prepared => {
    const key = `${board}/${at}/${updated}`
    let p = pictures.get(key)
    if (!p) {
      p = prepare(drawing, `nhd${board}-${at}-`)
      pictures.set(key, p)
      while (pictures.size > 32) pictures.delete(pictures.keys().next().value!)
    } else {
      pictures.delete(key)
      pictures.set(key, p)
    }
    return { ...p, svg: structuredClone(p.svg) }
  }

  // A diagram panel drawn with the states, as the one asking may see them.
  // ?dashboard=<id> or ?title=<a dashboard's title>, &panel=<its place among
  // the panels; the first diagram if not given>. ?format=svg: the SVG on its
  // own, and with &base=<nuthatch's address> each shape a link to its page.
  app.get('/api/v1/diagram', async (c) => {
    const { user, readOnly, token } = c.get('identity')
    const id = Number(c.req.query('dashboard'))
    const title = c.req.query('title')
    const row = Number.isInteger(id) && id > 0 ? deps.store.dashboard(user, id) : title ? deps.store.dashboards(user).find((d) => d.title === title) : undefined
    if (!row) return c.json({ error: 'no such dashboard' }, 404)
    const board = fromRow(row)
    const asked = c.req.query('panel')
    const at = asked === undefined ? board.widgets.findIndex((w) => w.type === 'diagram') : Number(asked)
    const panel = Number.isInteger(at) ? board.widgets[at] : undefined
    if (!panel || panel.type !== 'diagram') return c.json({ error: 'no such diagram' }, 404)
    if (!panel.drawing) return c.json({ error: 'the diagram has no drawing yet' }, 404)
    const base = c.req.query('base')
    if (base !== undefined && !/^https?:\/\/[\w.:[\]-]{1,200}(\/[\w./~-]{0,200})?$/.test(base)) throw new Refused('base is a web address')
    // For another page that shows the diagram, asking with a token; a browser's session may not
    // have its shapes link elsewhere (a link to anywhere, on nuthatch's own address).
    if (base !== undefined && !token) throw new Refused('base is for an API token')
    const prepared = preparedDiagram(board.id, at, board.updated, panel.drawing)
    const known = await queryAs(user, { table: 'hosts', columns: ['name'], limit: 5000 }, readOnly)
    const bindings = bindingsOf(prepared.model, known.rows.map((r) => String(r.name ?? '')))
    const hosts = wanted(bindings).hosts.map((h) => h.replace(/[\r\n]/g, ' ')).slice(0, 500)
    const or = (column: string) => [...hosts.map((h) => `Filter: ${column} = ${h}`), ...(hosts.length > 1 ? [`Or: ${hosts.length}`] : [])]
    const [hostRows, serviceRows] = hosts.length === 0 ? [{ rows: [] }, { rows: [] }] : await Promise.all([
      queryAs(user, { table: 'hosts', columns: ['name', 'state', 'has_been_checked', 'plugin_output', 'acknowledged', 'scheduled_downtime_depth'], headers: or('name'), limit: 5000 }, readOnly),
      queryAs(user, { table: 'services', columns: ['host_name', 'description', 'state', 'has_been_checked', 'plugin_output', 'perf_data', 'acknowledged', 'scheduled_downtime_depth'], headers: or('host_name'), limit: 20000 }, readOnly),
    ])
    const summary = applyStates(prepared, bindings, statesFrom(hostRows.rows, serviceRows.rows), base !== undefined ? { base: base.replace(/\/$/, '') } : {})
    const svg = serialize(prepared.svg)
    if (c.req.query('format') === 'svg') {
      return c.body(svg, 200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        // On its own, the SVG may run nothing and load nothing.
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      })
    }
    return c.json({ svg, ...summary })
  })

  app.delete('/api/v1/dashboards/:id', (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id) || !deps.store.deleteDashboard(c.get('identity').user, id)) return c.json({ error: 'no such dashboard of yours' }, 404)
    deps.store.audit(c.get('identity').user, '', 'dashboard deleted', String(id))
    return c.json({})
  })

  // Changing the config, for one role.
  async function configOf(c: Context<Env>): Promise<{ admin: ConfigAdmin; user: string }> {
    const { user, peer } = c.get('identity')
    if (peer && (peer.readOnly || !peer.config)) throw new Forbidden(`${peer.name} may not change the config here`)
    if (!(await who(user)).roles.has('config_edit')) throw new Forbidden('changing the config needs the role config_edit')
    const admin = deps.config?.get(c.req.param('backend') ?? '')
    if (!admin) throw new Refused(`the config of '${c.req.param('backend')}' cannot be changed here`)
    return { admin, user }
  }

  /** The site whose backend a config request names, with the site's name for it. */
  async function configSite(c: Context<Env>): Promise<{ site: RemoteSite; path: string } | undefined> {
    const name = c.req.param('backend') ?? ''
    const site = remotes.find((r) => r.owns(name))
    if (!site) return undefined
    await site.session(c.get('identity').user)
    return { site, path: `/api/v1/config/${encodeURIComponent(site.theirs(name) ?? name)}` }
  }

  app.get('/api/v1/config/:backend', async (c) => {
    const far = await configSite(c)
    if (far) return c.json({ ...(await far.site.call<Record<string, unknown>>(c.get('identity').user, 'GET', far.path)), backend: c.req.param('backend') })
    const state = await (await configOf(c)).admin.state()
    // How each contact is reached, from nuthatch's store.
    const reach = deps.store.reachAll(c.req.param('backend'))
    return c.json({ ...state, contacts: state.contacts?.map((k) => (reach.has(k.name) ? { ...k, reach: JSON.parse(reach.get(k.name) as string) } : k)) })
  })

  app.post('/api/v1/config/:backend', async (c) => {
    const far = await configSite(c)
    if (far) {
      const { user } = c.get('identity')
      const sent = await body(c)
      const result = await far.site.call(user, 'POST', far.path, sent)
      if (sent.dry_run !== true) deps.store.audit(user, c.req.param('backend'), 'config passed on', JSON.stringify(sent.change).slice(0, 200))
      return c.json(result)
    }
    const { admin, user } = await configOf(c)
    const backend = c.req.param('backend')
    const sent = await body(c)
    const change = sent.change as { kind?: string; name?: unknown; host?: { name?: unknown }; group?: { name?: unknown }; contact?: { name?: unknown } } | undefined
    if (typeof change !== 'object' || change === null || !['put', 'delete', 'put-group', 'delete-group', 'put-contact', 'delete-contact'].includes(String(change.kind))) {
      throw new Refused('a change is a put, a delete, a put-group or a delete-group')
    }
    const dryRun = sent.dry_run === true
    const what = `${change.kind} ${String(change.kind === 'put' ? change.host?.name : change.kind === 'put-group' ? change.group?.name : change.kind === 'put-contact' ? change.contact?.name : change.name)}`
    // How a contact is reached: checked before, kept after the engine has it.
    let reach: string | null | undefined
    if (change.kind === 'put-contact') {
      const given = (change.contact as Record<string, unknown> | undefined)?.reach
      const way = deps.pusher ? checkReach(given, deps.pusher.delivery()) : {}
      if (!deps.pusher && anyWay(given as never)) throw new Refused('notifications are not set up on this server ([notifications] in its config)')
      reach = anyWay(way) ? JSON.stringify(way) : null
    }
    try {
      const result = await admin.change(sent.revision, change as never, dryRun)
      if (!dryRun && change.kind === 'put-contact' && typeof change.contact?.name === 'string') {
        const previous = (change as { previous?: unknown }).previous
        if (typeof previous === 'string' && previous !== change.contact.name) deps.store.setReach(backend, previous, null)
        deps.store.setReach(backend, change.contact.name, reach ?? null)
      }
      if (!dryRun && change.kind === 'delete-contact' && typeof change.name === 'string') deps.store.setReach(backend, change.name, null)
      if (!dryRun) deps.store.audit(user, backend, 'config', what)
      return c.json(result)
    } catch (err) {
      if (!dryRun) deps.store.audit(user, backend, 'config refused', `${what}: ${err instanceof Error ? err.message : String(err)}`)
      throw err
    }
  })

  // How mail, chat and ntfy are sent: for config_edit, on this nuthatch.
  const delivering = async (c: Context<Env>) => {
    const { user } = c.get('identity')
    if (!(await who(user)).roles.has('config_edit')) throw new Forbidden('how notifications are sent is for the role config_edit')
    if (!deps.pusher) throw new Refused('notifications are not set up on this server ([notifications] in its config)')
    return { user, pusher: deps.pusher }
  }
  app.get('/api/v1/delivery', async (c) => {
    const { pusher } = await delivering(c)
    return c.json({ ...shown(pusher.delivery()), topic: newTopic(), ...(pusher.base ? { base: pusher.base } : {}) })
  })
  app.put('/api/v1/delivery', async (c) => {
    const { user, pusher } = await delivering(c)
    const kept = checkDelivery(await body(c), pusher.delivery())
    pusher.setDelivery(kept)
    deps.store.audit(user, '', 'delivery', [kept.email ? `mail ${kept.email.host}:${kept.email.port}` : 'no mail', `${kept.chats.length} chat`, `ntfy ${kept.ntfy.server}`].join(', '))
    return c.json(shown(kept))
  })
  // A test message, one way: by what is kept, so save first.
  app.post('/api/v1/delivery/test', async (c) => {
    const { pusher } = await delivering(c)
    const sent = await body(c)
    const kept = pusher.delivery()
    const title = 'nuthatch'
    const text = 'Notifications reach you this way.'
    if (sent.kind === 'email') {
      if (!kept.email) throw new Refused('save the mail settings first')
      await sendMail(kept.email, String(sent.to ?? ''), title, text)
    } else if (sent.kind === 'chat') {
      const chat = kept.chats.find((k) => k.name === sent.name)
      if (!chat) throw new Refused('save the chat link first')
      await sendChat(chat.url, chat.kind, title, text, pusher.base)
    } else if (sent.kind === 'ntfy') {
      const topic = checkReach({ ntfy: sent.topic }, kept).ntfy
      if (!topic) throw new Refused('an ntfy topic is needed')
      await sendNtfy(kept.ntfy.server, topic, title, text, false, pusher.base)
    } else {
      throw new Refused('a test is of email, chat or ntfy')
    }
    return c.json({ ok: true })
  })

  // The graphs of a host or a service: its performance data over the last
  // hours. For those who see it, as the lists decide.
  app.get('/api/v1/graph', async (c) => {
    const { user } = c.get('identity')
    const name = c.req.query('backend') ?? ''
    const host = c.req.query('host') ?? ''
    const service = c.req.query('service') ?? ''
    const hours = Math.min(24 * 92, Math.max(1, Number(c.req.query('hours')) || 24))
    // Or from one moment to another, at most 92 days apart.
    const from = Number(c.req.query('from'))
    const to = Number(c.req.query('to'))
    const span = Number.isFinite(from) && Number.isFinite(to) && to > from && c.req.query('from') !== undefined ? { from: Math.max(from, to - 92 * 86400), to } : null
    return c.json(await graphAs(user, name, host, service, span ?? hours))
  })

  /** The graphs of a host or a service, for a user who sees it. */
  async function graphAs(user: string, name: string, host: string, service: string, over: number | { from: number; to: number }): Promise<{ enabled: boolean; series: Series[] }> {
    if (/[\r\n]/.test(host + service) || host === '') throw new Refused('a graph is of a host, or of a host and a service')
    const site = remotes.find((r) => r.owns(name))
    if (site) {
      await site.session(user)
      const query = new URLSearchParams({ backend: site.theirs(name) ?? name, host, service, ...(typeof over === 'number' ? { hours: String(over) } : { from: String(over.from), to: String(over.to) }) })
      return site.call(user, 'GET', `/api/v1/graph?${query.toString()}`)
    }
    const backend = deps.backends.find((b) => b.name === name)
    if (!backend) throw new Refused(`no backend '${name}'`)
    if (!deps.graphs) return { enabled: false, series: [] }
    const { roles } = await who(user)
    const all = roles.has('all_hosts') || (service !== '' && roles.has('all_services'))
    if (!all) {
      const limited = await backend.enforcesAuth()
      const target: Target = service === '' ? { kind: 'host', host } : { kind: 'service', host, service }
      if (!limited || !(await sees(backend, user, target))) throw new Forbidden("not one of this user's hosts or services")
    }
    return { enabled: true, series: deps.graphs.series(name, host, service, over) }
  }

  /** What the interface is told of the assistant: nothing where it is not
   * set up, or the user may neither use it nor set its key. */
  function assistantFor(identity: Identity, roles: Roles): { assistant?: AssistantState } {
    const assistant = deps.assistant
    if (!assistant || identity.peer) return {}
    const uses = assistant.allows(identity.user)
    const setsKey = roles.has('config_edit')
    if (!uses && !setsKey) return {}
    return { assistant: { ready: uses && assistant.ready(), key: assistant.hasKey(), set_key: setsKey } }
  }

  // The assistant's key: for config_edit, kept on this nuthatch.
  app.put('/api/v1/assistant/key', async (c) => {
    const { user, peer } = c.get('identity')
    if (!deps.assistant) throw new Refused('the assistant is not set up on this server ([assistant] in its config)')
    if (peer || !(await who(user)).roles.has('config_edit')) throw new Forbidden('the assistant’s key is for the role config_edit')
    deps.assistant.setKey((await body(c)).key)
    deps.store.audit(user, '', 'assistant key', deps.assistant.hasKey() ? 'set' : 'removed')
    return c.json({ key: deps.assistant.hasKey() })
  })

  /** The assistant, for config_edit. */
  async function assistantAdmin(c: Context<Env>): Promise<{ user: string; assistant: Assistant }> {
    const { user, peer } = c.get('identity')
    if (!deps.assistant) throw new Refused('the assistant is not set up on this server ([assistant] in its config)')
    if (peer || !(await who(user)).roles.has('config_edit')) throw new Forbidden('the assistant’s settings are for the role config_edit')
    return { user, assistant: deps.assistant }
  }

  // Which service, address and model the assistant asks: for config_edit.
  // The key is never sent back.
  app.get('/api/v1/assistant/settings', async (c) => {
    const { assistant } = await assistantAdmin(c)
    return c.json(assistant.shown())
  })

  app.put('/api/v1/assistant/settings', async (c) => {
    const { user, assistant } = await assistantAdmin(c)
    const had = assistant.settings()
    assistant.setSettings(await body(c))
    const now = assistant.settings()
    const key = now.key === '' ? (had.key === '' ? 'none' : 'removed') : now.key === had.key ? 'kept' : 'set'
    const access = assistant.access()
    deps.store.audit(user, '', 'assistant settings', access.on ? `on for ${access.users.join(' ')}: ${now.service} ${now.url} ${now.model}, key ${key}` : `off, key ${key}`)
    return c.json(assistant.shown())
  })

  // The models a service offers, for the settings form.
  app.post('/api/v1/assistant/models', async (c) => {
    const { assistant } = await assistantAdmin(c)
    try {
      return c.json(await assistant.offered(await body(c), c.req.raw.signal))
    } catch (err) {
      if (err instanceof ModelError) throw new Refused(failure(err))
      throw err
    }
  })

  // What answers at an address typed, for config_edit: Ollama, an
  // OpenAI-compatible service or Anthropic, or what to do when nothing does.
  app.post('/api/v1/assistant/probe', async (c) => {
    const { user, assistant } = await assistantAdmin(c)
    const sent = await body(c)
    const answer = await assistant.probe(sent)
    const what = answer.found ? `${answer.found.service} at ${answer.found.url}${answer.hint ? `, ${answer.hint}` : ''}` : `${answer.hint ?? 'nothing'}${answer.detail ? `: ${answer.detail}` : ''}`
    deps.store.audit(user, '', 'assistant probe', `${String(sent.address).slice(0, 300)}: ${what}`.slice(0, 600))
    return c.json(answer)
  })

  // For the settings form, for config_edit: the model services that answer
  // on this machine's usual ports, and what it has to run a model on.
  app.get('/api/v1/assistant/setup', async (c) => {
    const { assistant } = await assistantAdmin(c)
    const [local, installed, hw] = await Promise.all([localServices(assistant.fetcher), ollamaInstalled(), assistant.machine()])
    const answer: SetupAnswer = { local, platform: process.platform, ollama_installed: installed, hardware: hw }
    return c.json(answer)
  })

  // A model's download size from Ollama's registry, and, for an Ollama on
  // this machine, whether it fits its GPUs. For config_edit.
  app.post('/api/v1/assistant/model-size', async (c) => {
    const { assistant } = await assistantAdmin(c)
    const sent = await body(c)
    if (typeof sent.name !== 'string' || sent.name.length > 200) throw new Refused('name is a model name')
    const bytes = await modelSize(sent.name, assistant.fetcher)
    if (bytes === undefined) return c.json({} satisfies ModelSize)
    const gpu = needs(bytes)
    let local = false
    try {
      local = typeof sent.url === 'string' && sent.url.trim() !== '' && isLocal(checkUrl(sent.url, 'ollama'))
    } catch {
      local = false
    }
    const answer: ModelSize = { bytes, gpu_gb: gpu, ...(local ? { fit: fit(gpu, await assistant.machine()) } : {}) }
    return c.json(answer)
  })

  // Ollama fetches a model, for config_edit: its progress as it comes. A
  // model is gigabytes: stopped when the page goes.
  app.post('/api/v1/assistant/pull', async (c) => {
    const { user, assistant } = await assistantAdmin(c)
    const sent = await body(c)
    const progress = assistant.pull(sent, sent.name, c.req.raw.signal)
    deps.store.audit(user, '', 'assistant model pull', String(sent.name).slice(0, 200))
    return streamSSE(c, async (stream) => {
      try {
        for await (const step of progress) await stream.writeSSE({ event: 'progress', data: JSON.stringify({ kind: 'progress', ...step }) })
        await stream.writeSSE({ event: 'done', data: JSON.stringify({ kind: 'done' }) })
        deps.store.audit(user, '', 'assistant model pulled', String(sent.name).slice(0, 200))
      } catch (err) {
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ kind: 'error', error: err instanceof ModelError ? failure(err) : err instanceof Error ? err.message : String(err) }) })
      }
    })
  })

  // A model tried on this site, for config_edit: two questions whose
  // answers are known, looked up as the user. Takes a few minutes at most.
  app.post('/api/v1/assistant/test', async (c) => {
    const { user, assistant } = await assistantAdmin(c)
    const sent = await body(c)
    const reader: Reader = {
      query: (query) => queryAs(user, query),
      graph: (backend, host, service, hours) => graphAs(user, backend, host, service, hours),
    }
    let usage = ''
    let outcome = 'not finished'
    try {
      const result = await assistant.test(user, sent, reader, c.req.raw.signal, (steps, input, output) => {
        usage = `; ${steps} steps, ${input} tokens in, ${output} out`
      })
      outcome = result.ok ? 'right' : 'wrong'
      return c.json(result)
    } finally {
      deps.store.audit(user, '', 'assistant model test', `${String(sent.model).slice(0, 200)}: ${outcome}${usage}`)
    }
  })

  // A question to the assistant: the answer comes as it is written, with
  // a line for each thing it looks at. It reads as the user, through the
  // same checks as the pages.
  app.post('/api/v1/assistant', async (c) => {
    const { user, peer, readOnly } = c.get('identity')
    const assistant = deps.assistant
    if (!assistant) throw new Refused('the assistant is not set up on this server ([assistant] in its config)')
    if (peer || !assistant.allows(user)) throw new Forbidden('the assistant is not turned on for this user')
    const sent = await body(c)
    // Refused here, before the stream starts, when it is not a conversation.
    conversation(sent.turns, sent.about)
    const reader: Reader = {
      query: (query) => queryAs(user, query),
      graph: (backend, host, service, hours) => graphAs(user, backend, host, service, hours),
      propose: (action) => proposable(user, readOnly === true, action),
    }
    const spent = (steps: number, input: number, output: number) => deps.store.audit(user, '', 'assistant', `${steps} steps, ${input} tokens in, ${output} out`)
    return streamSSE(c, async (stream) => {
      const abort = new AbortController()
      stream.onAbort(() => abort.abort())
      for await (const said of assistant.answer(user, sent.turns, sent.about, reader, abort.signal, spent)) {
        await stream.writeSSE({ event: said.kind, data: JSON.stringify(said) })
      }
    })
  })

  // MCP on or off, for this nuthatch. Never set: on where it was used
  // before there was a switch, so that an upgrade cuts no client off;
  // off elsewhere.
  function mcpOn(): boolean {
    const kept = deps.store.pref('', 'mcp')
    if (kept !== null) {
      try {
        return (JSON.parse(kept) as { on?: unknown }).on === true
      } catch {
        return false
      }
    }
    const on = deps.store.usedMcp()
    deps.store.setPref('', 'mcp', JSON.stringify({ on }))
    return on
  }

  async function mcpAdmin(c: Context<Env>): Promise<string> {
    const { user, peer } = c.get('identity')
    if (peer || !(await who(user)).roles.has('config_edit')) throw new Forbidden('MCP is turned on and off by the role config_edit')
    return user
  }

  app.get('/api/v1/mcp/settings', async (c) => {
    await mcpAdmin(c)
    return c.json({ on: mcpOn() })
  })

  app.put('/api/v1/mcp/settings', async (c) => {
    const user = await mcpAdmin(c)
    const { on } = await body(c)
    if (typeof on !== 'boolean') throw new Refused('on is true or false')
    deps.store.setPref('', 'mcp', JSON.stringify({ on }))
    deps.store.audit(user, '', 'mcp settings', on ? 'on' : 'off')
    return c.json({ on })
  })

  // MCP, for an AI client the user runs: the assistant's two tools, read
  // as the token's user. Only with an API token (a read-only one is
  // enough), and not from a web page: a browser sends an Origin header.
  app.post('/api/v1/mcp', async (c) => {
    const identity = c.get('identity')
    if (identity.token === undefined || identity.peer) return c.json({ error: 'MCP is used with an API token' }, 403)
    if (!mcpOn()) return c.json({ error: 'MCP is off on this server' }, 403)
    if (c.req.header('origin') !== undefined) return c.json({ error: 'not from a web page' }, 403)
    let message: unknown
    try {
      message = JSON.parse(await c.req.text())
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'the body is not JSON' } })
    }
    const reader: Reader = {
      query: (query) => queryAs(identity.user, query, identity.readOnly),
      graph: (backend, host, service, hours) => graphAs(identity.user, backend, host, service, hours),
    }
    const answer = await mcp(message, reader, VERSION, (what) => deps.store.audit(identity.user, '', 'mcp', `${identity.token || 'token'}: ${what}`))
    if (answer.body === undefined) return c.body(null, 202)
    return c.json(answer.body, answer.status as 200)
  })
  app.on(['GET', 'DELETE'], '/api/v1/mcp', (c) => c.json({ error: 'MCP here is POST only, without sessions' }, 405))

  // Notifications pushed to this user's browsers.
  app.get('/api/v1/notifications', (c) => {
    const { user } = c.get('identity')
    if (!deps.pusher) return c.json({ enabled: false, devices: [] })
    return c.json({
      enabled: true,
      key: deps.pusher.keys.publicKey,
      devices: deps.store.pushOf(user).map((row) => ({ name: row.name, created: row.created, endpoint: row.endpoint })),
    })
  })

  // Every notification held back for a while, by whoever may command the engines as a whole.
  const pause = new Pause(deps.store, deps.backends)
  const mayPause = async (user: string) => {
    const { roles } = await who(user)
    return roles.has('system_commands') && !roles.has('read_only')
  }
  app.get('/api/v1/notifications/pause', async (c) => c.json({ ...(await pause.state()), may: await mayPause(c.get('identity').user) }))

  for (const what of ['pause', 'resume'] as const) {
    app.post(`/api/v1/notifications/${what}`, async (c) => {
      const { user, peer } = c.get('identity')
      const sent = await body(c)
      if (peer?.readOnly) return c.json({ error: `${peer.name} may only read here` }, 403)
      if (!(await mayPause(user))) {
        deps.store.audit(user, '', 'command refused', `notifications ${what}: needs the role system_commands`)
        return c.json({ error: 'pausing notifications needs the role system_commands' }, 403)
      }
      const hours = sent.hours
      if (what === 'pause' && hours !== undefined && !(typeof hours === 'number' && hours > 0 && hours <= 168)) {
        throw new Refused('a pause lasts some hours, a week at most, or until resumed')
      }
      try {
        if (what === 'pause') await pause.pause(user, typeof hours === 'number' ? Math.round(hours * 3600) : undefined)
        else await pause.resume(user)
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 502)
      }
      return c.json({ ...(await pause.state()), may: true })
    })
  }

  app.post('/api/v1/notifications', async (c) => {
    const { user } = c.get('identity')
    if (!deps.pusher) throw new Refused('notifications are not set up on this server ([notifications] in its config)')
    const sent = await body(c)
    let subscription
    try {
      subscription = checkSubscription(sent.subscription)
    } catch (err) {
      throw new Refused(err instanceof Error ? err.message : String(err))
    }
    // eslint-disable-next-line no-control-regex
    const name = (typeof sent.name === 'string' ? sent.name : '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64) || 'a browser'
    if (deps.store.pushOf(user).length >= 20 && !deps.store.pushOf(user).some((row) => row.endpoint === subscription.endpoint)) {
      throw new Refused('twenty browsers are subscribed already; take one out first')
    }
    deps.store.addPush(user, subscription, name)
    deps.store.audit(user, '', 'push subscribed', name)
    return c.json({})
  })

  app.post('/api/v1/notifications/remove', async (c) => {
    const { user } = c.get('identity')
    const { endpoint } = await body(c)
    if (typeof endpoint !== 'string' || !deps.store.removePush(endpoint, user)) throw new Refused('no such subscription')
    return c.json({})
  })

  app.post('/api/v1/notifications/test', async (c) => {
    const { user } = c.get('identity')
    if (!deps.pusher) throw new Refused('notifications are not set up on this server')
    const counts = await deps.pusher.toUser(user, { title: 'nuthatch', body: 'Notifications reach this device.', url: '', tag: 'nuthatch-test' }, false)
    return c.json(counts)
  })

  // Looking at a host before adding it: from where its engine runs, so a
  // site's nuthatch looks for a backend of that site.
  app.post('/api/v1/config/:backend/discover', async (c) => {
    const far = await configSite(c)
    const { target, also } = await body(c)
    if (far) return c.json(await far.site.call(c.get('identity').user, 'POST', `${far.path}/discover`, { target, also }))
    const { user } = await configOf(c)
    deps.store.audit(user, c.req.param('backend'), 'looked at a host', String(target).slice(0, 200))
    return c.json(await discover(target, also ?? []))
  })

  // The tailnet's machines that the engine has no host for yet, to add one
  // from: as the tailscale on the engine's machine knows them.
  app.get('/api/v1/config/:backend/machines', async (c) => {
    const far = await configSite(c)
    if (far) return c.json(await far.site.call(c.get('identity').user, 'GET', `${far.path}/machines`))
    await configOf(c)
    const backend = deps.backends.find((b) => b.name === c.req.param('backend'))
    const machines = await (deps.tailnet ?? askTailscale)()
    if (machines === null || !backend) return c.json({ available: false, machines: [] })
    const known = new Set<string>()
    for (const row of await backend.query('GET hosts\nColumns: name address')) for (const value of row) known.add(String(value).toLowerCase().replace(/\.$/, ''))
    return c.json({ available: true, machines: machines.filter((m) => !known.has(m.address) && !known.has(m.name)) })
  })

  app.get('/api/v1/events', (c) =>
    streamSSE(c, async (stream) => {
      const stop = deps.events.listen((event, data) => void stream.writeSSE({ event, data }))
      stream.onAbort(stop)
      // A line every 15 seconds keeps proxies from closing the stream.
      while (!stream.aborted && !stream.closed) {
        await stream.sleep(15_000)
        await stream.write(': keep-alive\n\n')
      }
      stop()
    }),
  )

  // Agents: for the role config_edit, on this site's own backends.
  const codes = new InstallCodes()
  const joins = new Joins(deps.store)
  /** Installs over SSH under way or just done, by id: in memory, an hour. */
  interface Job {
    owner: string
    output: string
    done: boolean
    ok: boolean
    at: number
  }
  const jobs = new Map<string, Job>()
  // The key that signs the agent binaries, and their signatures.
  const signing = new AgentSigning(deps.store)
  /** A handover of keys put beside the binaries, taken when it is new. */
  function takeKeys(bin: string): void {
    const taken = signing.takeKeys(bin)
    if (!taken) return
    if ('refused' in taken) deps.store.audit('', '', 'agent signing keys refused', taken.refused)
    else deps.store.audit('', '', 'agent signing keys handed over', taken.ids.map((id) => id.slice(0, 16)).join(' '))
  }
  /** The binaries a host is given: while they are signed, only signed
   * ones, with their signatures. */
  function servedSums(): { sums: Map<string, string>; signed?: Map<string, { sum: string; time: number; signature: string }> } {
    if (!deps.agentBin) return { sums: new Map() }
    if (!signing.mode()) return { sums: binaries(deps.agentBin) }
    takeKeys(deps.agentBin)
    const signed = signing.signedSums(deps.agentBin)
    return { sums: new Map([...signed].map(([file, s]) => [file, s.sum])), signed }
  }

  async function agentsOf(c: Context<Env>): Promise<{ agents: Agents; user: string }> {
    const { user, peer } = c.get('identity')
    if (peer) throw new Forbidden('agents are added at their own site')
    if (!(await who(user)).roles.has('config_edit')) throw new Forbidden('agents need the role config_edit')
    const agents = deps.agents?.get(c.req.param('backend') ?? '')
    if (!agents || !deps.agentBin) throw new Refused(`no agents for '${c.req.param('backend')}' here`)
    return { agents, user }
  }
  /** Who fetched, for the audit log: behind a proxy, its last X-Forwarded-For. */
  function address(c: Context<Env>): string {
    // On nuthatch's own TLS listener nobody stands between: no proxy's header.
    const direct = (c.env as { incoming?: { socket?: { encrypted?: boolean } } } | undefined)?.incoming?.socket?.encrypted === true
    if ((deps.behindProxy ?? deps.cookieSecure) && !direct) {
      const last = (c.req.header('X-Forwarded-For') ?? '').split(',').pop()?.trim() ?? ''
      if (/^[0-9A-Fa-f:.]{2,45}$/.test(last)) return last
    }
    try {
      return getConnInfo(c).remote.address ?? 'unknown'
    } catch {
      return 'unknown'
    }
  }
  function baseOf(c: Context<Env>): string {
    if (deps.agentBase) return deps.agentBase
    const url = new URL(c.req.url)
    const host = c.req.header('host') ?? url.host
    return `${deps.cookieSecure ? 'https:' : url.protocol}//${host}`
  }

  /** An agent's row, with its system and its waiting proposals. */
  async function rowOf(agents: Agents, row: AgentRow): Promise<AgentRow> {
    const backend = agents.backend.name
    const kept = deps.setup ? await deps.setup.view(backend, row.host).catch(() => null) : null
    const current = deps.agentBin ? binariesVersion(deps.agentBin) : undefined
    return { ...row, ...(kept ? { os: kept.inventory.os.name || kept.inventory.os.family, proposals: kept.proposals.length } : {}), ...(current && !row.waiting ? { current } : {}) }
  }

  /** The ports a host's agent comes in at, on this machine: nuthatch's
   * listener, and the engine's when it is on this machine too. */
  function agentPorts(agents: Agents): number[] {
    const listen = deps.agentListen
    if (!listen) return []
    const engine = /^:(\d+)$/.exec(agents.settings.engine)?.[1]
    return [listen.port, ...(engine ? [Number(engine)] : [])]
  }

  // The key that signs the agent binaries: made here or uploaded, and the
  // binaries signed with it, by config_edit.
  async function signingOf(c: Context<Env>): Promise<{ user: string; bin: string }> {
    const { user, peer } = c.get('identity')
    if (peer) throw new Forbidden('agents are signed at their own site')
    if (!(await who(user)).roles.has('config_edit')) throw new Forbidden('agent signing needs the role config_edit')
    if (!deps.agentBin) throw new Refused('no [agents] here')
    return { user, bin: deps.agentBin }
  }
  app.get('/api/v1/agent-signing', async (c) => {
    const { bin } = await signingOf(c)
    takeKeys(bin)
    return c.json(signing.state(bin))
  })
  // Keys kept away from nuthatch: the certificates of the signing key and
  // the recovery key, made by `checkd sign --new-keys`.
  app.put('/api/v1/agent-signing/offline', async (c) => {
    const { user, bin } = await signingOf(c)
    const { signing: signingCert, recovery } = (await body(c)) as { signing?: unknown; recovery?: unknown }
    if (typeof signingCert !== 'string' || typeof recovery !== 'string' || signingCert.length > 32768 || recovery.length > 32768) throw new Refused('the signing key’s certificate and the recovery key’s, PEM')
    const before = signing.mode()
    // Given again, the handovers since would be lost: removed first, on purpose.
    if (before === 'offline') throw new Refused('there are offline keys: remove them first')
    signing.setOffline({ signing: signingCert, recovery })
    deps.store.audit(user, '', 'agent signing keys', `offline ${signing.ids().map((id) => id.slice(0, 16)).join(' ')}${before === 'here' ? ', handed over from the key kept here' : ''}`)
    return c.json(signing.state(bin))
  })
  app.delete('/api/v1/agent-signing/offline', async (c) => {
    const { user, bin } = await signingOf(c)
    signing.setOffline(null)
    deps.store.audit(user, '', 'agent signing keys', 'offline removed')
    return c.json(signing.state(bin))
  })
  app.put('/api/v1/agent-signing/key', async (c) => {
    const { user, bin } = await signingOf(c)
    const { cert, key, make } = (await body(c)) as { cert?: unknown; key?: unknown; make?: unknown }
    const held = make === true ? selfSigned('nuthatch agent signing') : typeof cert === 'string' && typeof key === 'string' && cert.length < 65536 && key.length < 65536 ? uploaded(cert, key) : null
    if (!held) throw new Refused('make, or a certificate and its key')
    if (signing.mode() === 'offline') throw new Refused('the keys are kept away from nuthatch: remove the offline keys first')
    signing.setKey(held)
    deps.store.checkpoint()
    const state = signing.state(bin)
    deps.store.audit(user, '', 'agent signing key', `${make === true ? 'made' : 'uploaded'} ${state.signer?.id.slice(0, 16) ?? ''}`)
    return c.json(state)
  })
  app.delete('/api/v1/agent-signing/key', async (c) => {
    const { user, bin } = await signingOf(c)
    signing.setKey(null)
    deps.store.checkpoint()
    deps.store.audit(user, '', 'agent signing key', 'removed')
    return c.json(signing.state(bin))
  })
  app.post('/api/v1/agent-signing/sign', async (c) => {
    const { user, bin } = await signingOf(c)
    if (signing.mode() === 'offline') throw new Refused('the keys are kept away from nuthatch: sign with checkd sign')
    const signed = await signing.sign(bin)
    deps.store.audit(user, '', 'agent binaries signed', `${signed.version ?? ''} ${Object.keys(signed.files).length} files`.trim())
    return c.json(signing.state(bin))
  })

  // Binaries that stay unsigned for three days are told of, once for each
  // build, to the users who may sign them: agents are not updated until
  // they are, and a lost key shows as a build that never is.
  const UNSIGNED_FOR = 3 * 24 * 3600_000
  async function tellUnsigned(now = Date.now()): Promise<void> {
    const pusher = deps.pusher
    if (!deps.agentBin || !pusher) return
    const state = signing.unsignedSince(deps.agentBin, now)
    if (!state || state.told || now - state.since < UNSIGNED_FOR) return
    const days = Math.floor((now - state.since) / 86400_000)
    const message = { title: 'Agent binaries not signed', body: `The agent binaries nuthatch serves have not been signed for ${days} days; agents are not updated until they are.`, url: 'config', tag: 'agent-signing' }
    const told = new Set<string>()
    try {
      for (const backend of deps.backends) {
        let names: string[] = []
        try {
          names = (await backend.query('GET contacts\nColumns: name')).map((row) => String(row[0]))
        } catch {
          continue
        }
        for (const name of names) {
          if (told.has(name) || !(await who(name)).roles.has('config_edit')) continue
          told.add(name)
          await pusher.toUser(name, message, false).catch(() => undefined)
          await pusher.toContact(backend, name, message, false).catch(() => undefined)
        }
      }
    } finally {
      // Once, also when it went wrong half-way: not again each hour.
      signing.toldUnsigned()
      deps.store.audit('', '', 'agent binaries not signed', `told ${[...told].join(' ') || 'nobody'}`)
    }
  }
  if (deps.unsignedEvery) {
    setInterval(() => void tellUnsigned().catch((err: unknown) => console.error(`agent signing: ${err instanceof Error ? err.message : String(err)}`)), deps.unsignedEvery).unref()
  }

  app.get('/api/v1/agents/:backend', async (c) => {
    const { agents } = await agentsOf(c)
    const rows = await Promise.all((await agents.list(signing.ids())).map((row) => rowOf(agents, row)))
    const listen = deps.agentListen
    if (!listen) return c.json({ agents: rows })
    // For a host: the address on its network first.
    const host = c.req.query('host')
    let addresses = listen.addresses
    if (host && agentName(host)) {
      const found = await agents.backend.query(`GET hosts\nColumns: address\nFilter: name = ${host}`).catch(() => [])
      addresses = await nearestFirst(addresses, String(found[0]?.[0] ?? '') || undefined)
    }
    const firewall = ufwGaps(agentPorts(agents), [...networksOf(listen.addresses).values()])
    return c.json({ agents: rows, addresses, ...(firewall.length ? { firewall } : {}) })
  })

  app.get('/api/v1/agents/:backend/:host/inventory', async (c) => {
    const { agents } = await agentsOf(c)
    const host = c.req.param('host')
    if (!agentName(host)) throw new Refused('a host name of letters, digits, ., - and _')
    // Taken up at once, not at the next look round.
    const file = agents.inventoryFile(host)
    if (file && deps.setup && agents.hosts().includes(host)) await deps.setup.take(agents.backend.name, host, file.text, file.received)
    const row = (await agents.list(signing.ids())).find((r) => r.host === host)
    return c.json({ inventory: deps.setup ? await deps.setup.view(agents.backend.name, host) : null, agent: row ? await rowOf(agents, row) : null })
  })

  app.post('/api/v1/agents/:backend/:host/proposals', async (c) => {
    const { agents, user } = await agentsOf(c)
    const host = c.req.param('host')
    if (!agentName(host) || !deps.setup) throw new Refused('no such host')
    const sent = await body(c)
    try {
      const added = await deps.setup.decide(agents.backend.name, host, sent.add, sent.dismiss)
      if (added.length > 0) deps.store.audit(user, agents.backend.name, 'config', `checks of ${host}: ${added.join(', ')}`)
      return c.json({ added })
    } catch (err) {
      if (err instanceof Unverified) return c.json({ error: err.message, output: err.output }, 422)
      if (err instanceof Conflict) return c.json({ error: err.message }, 409)
      throw err
    }
  })

  /** What an install is for, checked, and nuthatch's address for the host. */
  function planOf(c: Context<Env>, agents: Agents, sent: Record<string, unknown>) {
    const { host, os } = sent
    if (!agentName(host)) throw new Refused('a host name of letters, digits, ., - and _')
    if (os !== 'linux' && os !== 'windows') throw new Refused('os is linux or windows')
    const nrpe = os === 'linux' && sent.nrpe === true
    if (nrpe && /^wss?:/.test(agents.settings.engine)) throw new Refused('NRPE needs the engine to reach the host, which it does not through a proxy or tunnel')
    let base: string
    let at: string
    const listen = deps.agentListen
    if (listen) {
      // nuthatch's own listener, its certificate checked by its pins.
      at = typeof sent.address === 'string' && sent.address !== '' ? sent.address : (listen.addresses[0] ?? '')
      if (!listen.addresses.includes(at)) throw new Refused(`address is one of ${listen.addresses.join(', ')}`)
      base = `https://${at.includes(':') ? `[${at}]` : at}:${listen.port}`
    } else {
      // The script carries a token and is run as root: never over plain
      // HTTP, but to this machine itself.
      base = baseOf(c)
      if (!base.startsWith('https://') && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(base)) {
        throw new Refused('install commands need nuthatch at an https address: set url or listen under [agents]')
      }
      if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+(\/[A-Za-z0-9._~/-]*)?$/.test(base)) throw new Refused('this address cannot go into a command; set url under [agents]')
      at = new URL(base).hostname.replace(/^\[|\]$/g, '')
    }
    return { host, os, nrpe, plugins: sent.plugins === true, base, at, pin: listen?.pin } as const
  }

  /** A new token and a one-use code for a planned install. */
  async function issue(agents: Agents, plan: ReturnType<typeof planOf>) {
    const token = await agents.add(plan.host)
    const install = { backend: agents.backend.name, host: plan.host, token, os: plan.os, nrpe: plan.nrpe, plugins: plan.plugins, base: plan.base, address: plan.at, ...(plan.pin ? { pin: plan.pin } : {}) }
    const { code, until } = codes.make(install)
    agents.noteIssued(plan.host, new URL(plan.base).host, engineOf(install, agents.settings).replace(/^wss?:\/\//, ''))
    return { install, until, url: `${plan.base}/agent/install/${code}` }
  }

  // Join codes, and the machines waiting to join by them: for config_edit.
  app.get('/api/v1/agents/:backend/joins', async (c) => {
    const { agents } = await agentsOf(c)
    return c.json({ codes: joins.list(agents.backend.name), waiting: joins.waitingFor(agents.backend.name) })
  })
  app.post('/api/v1/agents/:backend/joins', async (c) => {
    const { agents, user } = await agentsOf(c)
    const sent = await body(c)
    // Where machines reach nuthatch: as for an install command.
    const plan = planOf(c, agents, { host: 'join', os: 'linux', ...(typeof sent.address === 'string' ? { address: sent.address } : {}) })
    const hours = sent.hours === undefined ? 24 : sent.hours
    const uses = sent.uses === undefined ? 1 : sent.uses
    const { code, join } = joins.make(agents.backend.name, user, hours as number, uses as number, { base: plan.base, address: plan.at, ...(plan.pin ? { pin: plan.pin } : {}) })
    deps.store.audit(user, agents.backend.name, 'agent join code', `made ${join.id}, ${join.uses} use${join.uses === 1 ? '' : 's'}, until ${new Date(join.until).toISOString()}`)
    const url = `${plan.base}/agent/join/${code}`
    return c.json({ id: join.id, until: join.until, uses: join.uses, command: installCommand({ os: 'linux', ...(plan.pin ? { pin: plan.pin } : {}) }, url) })
  })
  app.delete('/api/v1/agents/:backend/joins/:id', async (c) => {
    const { agents, user } = await agentsOf(c)
    if (!joins.revoke(agents.backend.name, c.req.param('id'))) throw new Refused('no such join code')
    deps.store.audit(user, agents.backend.name, 'agent join code', `taken back ${c.req.param('id')}`)
    return c.json({ codes: joins.list(agents.backend.name), waiting: joins.waitingFor(agents.backend.name) })
  })
  app.post('/api/v1/agents/:backend/joins/waiting/:id', async (c) => {
    const { agents, user } = await agentsOf(c)
    const backend = agents.backend.name
    const w = joins.get(backend, c.req.param('id'))
    if (!w) throw new Refused('no such machine waits')
    const sent = await body(c)
    if (sent.approve !== true) {
      joins.settle(w, 'refused')
      deps.store.audit(user, backend, 'agent join refused', `${w.name} from ${w.from}`)
      return c.json({ codes: joins.list(backend), waiting: joins.waitingFor(backend) })
    }
    const host = sent.host === undefined ? w.name : sent.host
    if (!agentName(host)) throw new Refused('a host name of letters, digits, ., - and _')
    if (agents.hosts().includes(host)) throw new Refused(`${host} has an agent already`)
    // An install made and not connected yet would lose its token to this one.
    if (agents.pending(host)) throw new Refused(`${host} has an agent being installed: remove it first`)
    // Not approved twice while this one goes on.
    w.settling = true
    try {
      // The host in the engine's config: there already, or added here. One
      // there already gets its checks from this machine: approved again, and
      // knowingly, only.
      const found = await agents.backend.query(`GET hosts\nColumns: name address\nFilter: name = ${host}`)
      const known = found.length > 0
      if (known && sent.existing !== true) throw new Refused(`${host} is in the engine already, at ${String(found[0]?.[1] ?? '')}: approve again to have its checks run by this machine`)
      if (!known) {
        const admin = deps.config?.get(backend)
        if (!admin) throw new Refused(`the engine has no host ${host}, and nuthatch does not keep its config: add the host there first`)
        if (!(await who(user)).roles.has('config_edit')) throw new Forbidden('adding a host needs the role config_edit')
        const state = await admin.state()
        const use = state.templates?.host[0]
        if (!use) throw new Refused('the engine has no host template to build the host on')
        const address = sent.address === undefined ? w.from : sent.address
        if (typeof address !== 'string' || !/^[A-Za-z0-9.:-]{1,253}$/.test(address)) throw new Refused('an address')
        await admin.change(state.revision, { kind: 'put', host: { name: host, address, use, hostgroups: [], contacts: [], contact_groups: [], services: [] } } as never, false)
        deps.store.audit(user, backend, 'config', `put ${host} (joined)`)
      }
      const plan = { host, os: 'linux' as const, nrpe: sent.nrpe === true, plugins: sent.plugins === true, base: w.base, at: w.address, pin: w.pin ? deps.agentListen?.pin : undefined }
      const { install } = await issue(agents, plan)
      joins.settle(w, { script: scriptFor(agents, install) })
      deps.store.audit(user, backend, 'agent join approved', `${w.name} from ${w.from} as ${host}${known ? ' (in the engine already)' : ''}`)
      return c.json({ codes: joins.list(backend), waiting: joins.waitingFor(backend) })
    } finally {
      // Refused or failed on the way: it waits again.
      if (w.answer === undefined) w.settling = false
    }
  })

  app.post('/api/v1/agents/:backend', async (c) => {
    const { agents, user } = await agentsOf(c)
    const plan = planOf(c, agents, await body(c))
    const { install, until, url } = await issue(agents, plan)
    deps.store.audit(user, agents.backend.name, 'agent', `${plan.host} (${plan.os}${plan.nrpe ? ', nrpe' : ''})`)
    return c.json({ until, command: installCommand(install, url) })
  })

  // Over SSH: nuthatch logs in to the host and runs the command itself,
  // with a login given for this run alone and kept nowhere.
  app.post('/api/v1/agents/:backend/ssh-keys', async (c) => {
    await agentsOf(c)
    const sent = await body(c)
    const port = sent.port === undefined ? 22 : sent.port
    if (!sshAddress(sent.address) || typeof port !== 'number') throw new Refused('an address, and a port')
    const keys = await hostKeys(sent.address, port)
    if (keys.length === 0) throw new Refused(`no SSH server answered at ${sent.address}:${port}`)
    return c.json({ keys: keys.map(({ type, fingerprint }) => ({ type, fingerprint })) })
  })

  app.post('/api/v1/agents/:backend/ssh', async (c) => {
    const { agents, user } = await agentsOf(c)
    const sent = await body(c)
    const plan = planOf(c, agents, sent)
    const login = (typeof sent.ssh === 'object' && sent.ssh !== null ? sent.ssh : {}) as Record<string, unknown>
    const port = login.port === undefined ? 22 : login.port
    const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
    if (!sshAddress(login.address) || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Refused('an SSH address and port')
    if (!sshUser(login.user)) throw new Refused('an SSH user')
    const password = text(login.password)
    const key = text(login.key)
    if (!password === !key) throw new Refused('a password or a key')
    const seenKeys = (await hostKeys(login.address, port)).filter((k) => k.fingerprint === login.fingerprint)
    if (seenKeys.length === 0) throw new Refused("the host's key is not the one shown: fetch it again")
    const sudo = text(login.sudo_password) ?? password ?? ''
    const id = randomBytes(12).toString('base64url')
    const job: Job = { owner: user, output: '', done: false, ok: false, at: Date.now() }
    for (const [old, held] of jobs) if (Date.now() - held.at > 3600_000) jobs.delete(old)
    jobs.set(id, job)
    const where = `${login.user}@${login.address}:${port}`
    deps.store.audit(user, agents.backend.name, 'agent over ssh', `${plan.host} (${plan.os}${plan.nrpe ? ', nrpe' : ''}) as ${where}`)
    const sshLogin = { address: login.address, port, user: login.user, password, key, passphrase: text(login.passphrase) }
    const say = (more: string) => {
      job.output = (job.output + more).slice(-65536)
    }
    // First, from the host: does it reach this machine at the agent ports?
    // The address it reaches is the one its agent is given.
    const reachable = async (): Promise<typeof plan | null> => {
      const listen = deps.agentListen
      const ports = agentPorts(agents)
      if (!listen || ports.length === 0) return plan
      const order = [plan.at, ...listen.addresses.filter((a) => a !== plan.at)]
      say(`Can ${plan.host} reach this machine (port ${ports.join(' and ')})?\n`)
      let probed = ''
      const code = await runOver(sshLogin, seenKeys, probeCommand(plan.os, order, ports), '', (more) => (probed += more), 2 * 60_000)
      const { reached, missed } = readProbe(probed)
      if (code === 255 && reached.length === 0 && missed.size === 0) {
        say(probed)
        return null
      }
      for (const a of order) say(reached.includes(a) ? `  ${a}: yes\n` : missed.has(a) ? `  ${a}: no (port ${missed.get(a)?.join(', ')})\n` : '')
      const at = order.find((a) => reached.includes(a))
      if (at === undefined) {
        if (missed.size === 0) {
          // The host could not run the check: install anyway, as asked.
          say(probed.trim() ? `${probed.trim()}\n` : '')
          return plan
        }
        const gaps = ufwGaps(ports, [...networksOf(listen.addresses).values()])
        say(`\n${plan.host} cannot reach this machine, so its agent could not connect. Nothing was installed.\n`)
        say(gaps.length ? `This machine's firewall keeps it out. Here, run:\n${[...new Set(gaps.map((g) => `  ${g.command}`))].join('\n')}\n` : `A firewall here or on ${plan.host} may keep it out.\n`)
        return null
      }
      return at === plan.at ? plan : { ...plan, at, base: `https://${at.includes(':') ? `[${at}]` : at}:${listen.port}` }
    }
    void reachable()
      .then(async (checked) => {
        // Not reachable: said why already.
        if (!checked) return -1
        const { install, url } = await issue(agents, checked)
        if (checked.at !== plan.at) say(`Using ${checked.at}.\n`)
        say('\n')
        return runOver(sshLogin, seenKeys, sshCommand(install, url, sshLogin.user), plan.os === 'linux' && sshLogin.user !== 'root' ? `${sudo}\n` : '', say)
      })
      .then((code) => {
        job.ok = code === 0
        if (/Host key verification failed/.test(job.output)) job.output = "The host's key is not the one shown."
        else if (code === 255 && /kex_exchange_identification|Connection reset by/.test(job.output)) job.output += '\nThe SSH server refused the connection. After a wrong login it may refuse for a while: try again in a minute.'
        else if (code > 0) job.output += `\n(exit ${code})`
      })
      .catch((err: unknown) => {
        job.output += `\n${err instanceof Error ? err.message : String(err)}`
      })
      .finally(() => {
        job.done = true
        deps.store.audit(user, agents.backend.name, job.ok ? 'agent over ssh done' : 'agent over ssh failed', `${plan.host} as ${where}`)
      })
    return c.json({ job: id })
  })

  app.get('/api/v1/agents/jobs/:id', async (c) => {
    const { user } = c.get('identity')
    const job = jobs.get(c.req.param('id'))
    if (!job || job.owner !== user) return c.json({ error: 'no such job' }, 404)
    return c.json({ done: job.done, ok: job.ok, output: job.output })
  })

  // An update of a host's agent, at its next asking for updates.
  app.post('/api/v1/agents/:backend/:host/update', async (c) => {
    const { agents, user } = await agentsOf(c)
    const host = c.req.param('host')
    if (!agentName(host)) throw new Refused('a host name of letters, digits, ., - and _')
    agents.askUpdate(host)
    deps.store.audit(user, agents.backend.name, 'agent update asked', host)
    return c.json({})
  })

  app.delete('/api/v1/agents/:backend/:host', async (c) => {
    const { agents, user } = await agentsOf(c)
    const host = c.req.param('host')
    if (!(await agents.remove(host))) return c.json({ error: 'no such agent' }, 404)
    deps.setup?.forget(agents.backend.name, host)
    deps.store.audit(user, agents.backend.name, 'agent removed', host)
    return c.json({})
  })

  app.all('/api/*', (c) => c.json({ error: 'no such thing' }, 404))

  // What a monitored host fetches: its install script, once, by its code;
  // and the agent binaries, which hold nothing secret.
  /** The install script of an install, with the binaries served now. */
  function scriptFor(agents: Agents, install: Install): string {
    const { sums, signed } = servedSums()
    const certs = signing.certs()
    const signer = certs && signed ? { cert: certs, times: new Map([...signed].map(([file, s]) => [file, s.time])) } : undefined
    const facts = { install, settings: agents.settings, ca: agents.ca(), sums, ...(signer ? { signer } : {}) }
    return install.os === 'linux' ? linuxScript(facts) : windowsScript(facts)
  }

  app.get('/agent/install/:code', (c) => {
    // A look ahead (HEAD, a link preview) does not use the code up.
    if (c.req.method === 'HEAD') return c.body(null, 200)
    const install = codes.take(c.req.param('code'))
    const agents = install && deps.agents?.get(install.backend)
    if (!install || !agents || !deps.agentBin) return c.text('This install code is used or has expired. Make a new one in nuthatch.\n', 404)
    deps.store.audit('', install.backend, 'agent install fetched', `${install.host} from ${address(c)}`)
    agents.noteFetched(install.host)
    return c.text(scriptFor(agents, install), 200, { 'Cache-Control': 'no-store' })
  })

  // Machines that ask to join with a join code (joins.ts): the script that
  // asks, the asking, and the answer when someone has given it.
  app.get('/agent/join/:code', (c) => {
    if (c.req.method === 'HEAD') return c.body(null, 200)
    const join = joins.find(c.req.param('code'))
    if (!join) return c.text('This join code is not in force. Make a new one in nuthatch.\n', 404)
    // The listener's pin as it is now: a renewed certificate changes it.
    return c.text(joinScript(join.base, c.req.param('code'), join.pin ? deps.agentListen?.pin : undefined), 200, { 'Cache-Control': 'no-store' })
  })
  app.post('/agent/join/:code', async (c) => {
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
    try {
      const { ticket, join, name } = joins.ask(c.req.param('code'), form as Record<string, unknown>, address(c))
      deps.store.audit('', join.backend, 'agent join asked', `${name} from ${address(c)}`)
      return c.text(ticket, 200, { 'Cache-Control': 'no-store' })
    } catch (err) {
      return c.text(`${err instanceof Error ? err.message : String(err)}\n`, 404)
    }
  })
  app.get('/agent/join/wait/:ticket', (c) => {
    const answer = joins.answer(c.req.param('ticket'))
    if (answer === 'waiting') return c.text('waiting\n', 202, { 'Cache-Control': 'no-store' })
    if (answer === 'refused') return c.text('refused\n', 403)
    if (answer === 'gone' || answer === undefined) return c.text('not waited for\n', 404)
    return c.text(answer.script, 200, { 'Cache-Control': 'no-store' })
  })

  // A host's agent asks whether it is to be replaced: with the host's
  // token, its machine, the checksum of the binary it has, and the keys it
  // takes signatures of. The answer is `none`, `update <file> <sha256>`,
  // or to an agent that checks signatures `update <file> <sha256> <time>
  // <signature>`; to one that takes handovers of keys (keys=1) and has
  // keys from before one, first `keys <hex>` on a line of its own
  // (checkd's docs/agent.md).
  app.get('/agent/update/:backend/:host', (c) => {
    const host = c.req.param('host')
    const agents = deps.agents?.get(c.req.param('backend'))
    const token = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '')?.[1] ?? ''
    if (!agents || !agents.tokenOf(host, token)) return c.text('not found\n', 404)
    const sha = (name: string) => {
      const value = c.req.query(name)
      return value && /^[0-9a-f]{64}$/.test(value) ? value : undefined
    }
    const file = binaryFor(c.req.query('os') ?? 'linux', c.req.query('arch') ?? '')
    const { sums, signed } = servedSums()
    const sum = file ? sums.get(file) : undefined
    const signature = file ? signed?.get(file) : undefined
    const served: Served | undefined = file && sum ? { file, sum, ...(signature ? { signed: { time: signature.time, signature: signature.signature } } : {}) } : undefined
    const said = (c.req.query('signer') ?? '').split(',').filter((id) => /^[0-9a-f]{64}$/.test(id)).slice(0, 8)
    // Handed over first, the agent takes the keys it is given.
    const handover = said.length > 0 && c.req.query('keys') === '1' ? signing.handoverFor(said) : undefined
    const signers = handover ? handover.to : said
    const asking = { have: c.req.query('have') ?? '', ...(signers.length > 0 ? { signers } : {}), ...(sha('refused') ? { refused: sha('refused') } : {}) }
    // With offline keys, a build only for an agent that has them all: one
    // a handover behind is given that first, and the build the next time.
    const now = signing.ids()
    const same = signers.length === now.length && signers.every((id) => now.includes(id))
    const update = agents.update(host, served, asking, deps.agentUpdate === true, signing.mode() === 'offline' && !same ? [] : now)
    const keys = handover ? `keys ${Buffer.from(handover.text).toString('hex')}\n` : ''
    if (handover) deps.store.audit('', agents.backend.name, 'agent keys handed over', `${host} from ${address(c)}`)
    if (!update) return c.text(`${keys}none\n`, 200, { 'Cache-Control': 'no-store' })
    deps.store.audit('', agents.backend.name, 'agent update fetched', `${host} from ${address(c)}`)
    const tail = signers.length > 0 && update.signed ? ` ${update.signed.time} ${update.signed.signature}` : ''
    return c.text(`${keys}update ${update.file} ${update.sum}${tail}\n`, 200, { 'Cache-Control': 'no-store' })
  })

  app.get('/agent/bin/:file', async (c) => {
    const file = c.req.param('file')
    if (!deps.agentBin || !binaries(deps.agentBin).has(file)) return c.text('not found\n', 404)
    const path = join(deps.agentBin, file)
    const { size } = await stat(path)
    const data = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>
    return c.body(data, 200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size), 'Cache-Control': 'no-cache' })
  })

  // The interface's files hold nothing secret and are served to anyone,
  // so that the login page can load. A path that is no file is the
  // interface's own (its router's), and gets index.html; but a file of
  // the build that is not there (an old script after an update) is 404,
  // never index.html in its place, which a browser or the service worker
  // would keep as that script.
  const root = deps.webRoot
  if (root !== undefined) {
    app.get('*', async (c) => {
      const path = decodeURIComponent(c.req.path)
      const wanted = normalize(join(root, path))
      const inside = wanted === root || wanted.startsWith(root.endsWith(sep) ? root : root + sep)
      const buildFile = path.startsWith('/assets/') || (/^\/[^/]+$/.test(path) && TYPES[extname(path)] !== undefined)
      const files = !inside ? [join(root, 'index.html')] : buildFile ? [wanted] : extname(wanted) !== '' ? [wanted, join(root, 'index.html')] : [join(root, 'index.html')]
      for (const file of files) {
        try {
          const data = await readFile(file)
          const hashed = file.includes(`${sep}assets${sep}`)
          return c.body(new Uint8Array(data), 200, {
            'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
            'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
            'X-Content-Type-Options': 'nosniff',
          })
        } catch {
          // Not there: the next one.
        }
      }
      return c.text('not found\n', 404)
    })
  }
  return app
}

/** What nuthatch's own listener for hosts answers: the install script and
 * the binaries, and nothing else of the app. */
export function hostsOnly(fetch: (request: Request, env?: unknown) => Response | Promise<Response>) {
  return (request: Request, env?: unknown): Response | Promise<Response> => {
    const { pathname } = new URL(request.url)
    const wanted =
      ((request.method === 'GET' || request.method === 'HEAD') &&
        (/^\/agent\/(install|bin|join)\/[A-Za-z0-9._-]+$/.test(pathname) || /^\/agent\/join\/wait\/[A-Za-z0-9_-]+$/.test(pathname) || /^\/agent\/update\/[A-Za-z0-9._%-]+\/[A-Za-z0-9._-]+$/.test(pathname))) ||
      (request.method === 'POST' && /^\/agent\/join\/[A-Za-z0-9_-]+$/.test(pathname))
    return wanted ? fetch(request, env) : new Response('not found\n', { status: 404 })
  }
}
