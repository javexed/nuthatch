import { X509Certificate, createDecipheriv, createECDH, createHash, generateKeyPairSync, hkdfSync, randomBytes, verify as cryptoVerify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { FoundPort, QueryAnswer, Role } from '@nuthatch/api'
import bcrypt from 'bcryptjs'
import * as unixcrypt from 'unixcrypt'
import { describe, expect, it } from 'vitest'
import { Agents, pinOf } from './agents.ts'
import { buildApp, hostsOnly } from './app.ts'
import { Htpasswd, Limiter, proxyLogin, tailnetUsers, verify } from './auth.ts'
import type { Backend } from './backend.ts'
import { checkCommand, isService } from './commands.ts'
import { CATALOGUE_NAMES, catalogueFile, pluginsDir } from './catalogue.ts'
import { ConfigAdmin, aggregateArgs, aggregateOf, checkContact, checkGroup, contactText, readContactFile, checkHost, groupFile, groupText, hostFile, readGroupFile, readHostFile } from './configadmin.ts'
import { discover, guessSystem, hostName, parseTarget, suggest, tailnetMachines } from './discover.ts'
import { HostSetup } from './hostsetup.ts'
import { open as openProposals, plan, readInventory } from './proposals.ts'
import { Events } from './events.ts'
import { Graphs, thin } from './graphs.ts'
import { PathMap, mainWith, parseObjects, templates, writeObjects } from './nagioscfg.ts'
import { Pause } from './pause.ts'
import { RolesConfig, access, checkColumns, checkHeaders } from './policy.ts'
import { Pusher, digestOf, messageOf, parseNotice } from './push.ts'
import { compare, limits, merge, rows, stats } from './query.ts'
import { bySubnet, inside, networksOf, probeCommand, readProbe, ufwGaps } from './reach.ts'
import { RemoteSite } from './remote.ts'
import { selfSigned, signBinary, signHandover, statement } from './signing.ts'
import { Store } from './store.ts'
import { checkSubscription, encrypt, newServerKeys, publicKeyOf, vapid } from './webpush.ts'

const roles = (...held: Role[]) => new Set<Role>(held)

describe('the store', () => {
  it('keeps sessions, tokens, preferences and the audit log', () => {
    const store = new Store(':memory:')
    const { cookie, session } = store.newSession('ann')
    expect(store.session(cookie)).toEqual(session)
    expect(store.session('not a cookie')).toBeNull()
    store.endSession(cookie)
    expect(store.session(cookie)).toBeNull()

    const { id, token } = store.newToken('ann', 'phone')
    expect(store.tokenUser(token)).toBe('ann')
    expect(store.tokens('ann')).toHaveLength(1)
    expect(store.deleteToken('bob', id)).toBe(false)
    expect(store.deleteToken('ann', id)).toBe(true)
    expect(store.tokenUser(token)).toBeNull()

    store.setPref('ann', 'theme', '"dark"')
    store.setPref('ann', 'theme', '"light"')
    expect(store.pref('ann', 'theme')).toBe('"light"')
    expect(store.pref('bob', 'theme')).toBeNull()

    store.audit('ann', 'site', 'command', 'x')
    expect(store.auditTail(5)).toHaveLength(1)
  })
})

describe('passwords', () => {
  it('reads apr1 as openssl writes it', async () => {
    // openssl passwd -apr1 -salt <salt> <password>
    expect(await verify('s3cret', '$apr1$Xy12AbCd$J016AtqHNNVnJHmaiyxUC1')).toBe(true)
    expect(await verify('a much longer password than sixteen bytes', '$apr1$ab$ZgbyBttfAvWjwKDroS41O1')).toBe(true)
    expect(await verify('s3cred', '$apr1$Xy12AbCd$J016AtqHNNVnJHmaiyxUC1')).toBe(false)
  })

  it('checks each form of an htpasswd file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuthatch-auth-'))
    const file = join(dir, 'htpasswd')
    writeFileSync(file, `ann:${bcrypt.hashSync('s3cret', 4)}\nbob:${unixcrypt.encrypt('other', '$6$saltsalt')}\ncat:$apr1$Xy12AbCd$J016AtqHNNVnJHmaiyxUC1\nold:abJnggxhB/yWI\n`)
    const htpasswd = new Htpasswd(file)
    expect(htpasswd.warnings).toHaveLength(1)
    expect(await htpasswd.check('ann', 's3cret')).toBe(true)
    expect(await htpasswd.check('ann', 'wrong')).toBe(false)
    expect(await htpasswd.check('bob', 'other')).toBe(true)
    expect(await htpasswd.check('cat', 's3cret')).toBe(true)
    expect(await htpasswd.check('old', 'anything')).toBe(false)
    expect(await htpasswd.check('ghost', 's3cret')).toBe(false)
    rmSync(dir, { recursive: true })
  })

  it('limits failed logins', () => {
    let time = 0
    const limiter = new Limiter(() => time)
    const keys = ['user:ann', 'addr:192.0.2.9']
    for (let n = 0; n < 5; n++) {
      expect(limiter.blocked(keys)).toBe(false)
      limiter.failed(keys)
    }
    expect(limiter.blocked(keys)).toBe(true)
    expect(limiter.blocked(['user:bob'])).toBe(false)
    limiter.succeeded('user:ann')
    expect(limiter.blocked(['user:ann'])).toBe(false)
    expect(limiter.blocked(['addr:192.0.2.9'])).toBe(true)
    time = 301_000
    expect(limiter.blocked(keys)).toBe(false)
  })
})

describe('the policy', () => {
  it('gives roles by name and by contact group', () => {
    const config = new RolesConfig({
      authorized_for_all_hosts: ['ann'],
      authorized_contactgroup_for_read_only: ['guests'],
      authorized_for_system_information: ['*'],
    })
    expect([...config.resolve('ann', [])]).toEqual(['all_hosts', 'system_information'])
    expect([...config.resolve('bob', ['guests'])]).toEqual(['system_information', 'read_only'])
    expect(() => new RolesConfig({ authorized_for_everything: [] })).toThrow()
    expect(() => new RolesConfig({ authorised_for_all_hosts: [] })).toThrow()
  })

  it('limits tables', () => {
    expect(access('hosts', roles()).kind).toBe('limited')
    expect(access('hosts', roles('all_hosts')).kind).toBe('all')
    expect(access('services', roles('all_hosts')).kind).toBe('all')
    expect(access('services', roles('all_services')).kind).toBe('all')
    expect(access('log', roles('all_services')).kind).toBe('limited')
    expect(access('contacts', roles('all_hosts')).kind).toBe('denied')
    expect(access('contacts', roles('configuration_information')).kind).toBe('all')
    expect(access('status', roles()).kind).toBe('denied')
    expect(access('nothing', roles('all_hosts')).kind).toBe('denied')
  })

  it('lets only filters and stats through', () => {
    expect(() => checkHeaders(['Filter: state > 0', 'Filter: name ~ web', 'Or: 2'], false, roles())).not.toThrow()
    expect(() => checkHeaders(['Filter: state = 0\nCOMMAND [1] SHUTDOWN_PROGRAM'], false, roles())).toThrow()
    expect(() => checkHeaders(['AuthUser: admin'], true, roles())).toThrow()
    expect(() => checkHeaders(['Stats: state = 0'], false, roles())).toThrow()
    expect(() => checkHeaders(['Filter: custom_variables ~ PASSWORD secret'], false, roles())).toThrow()
    expect(() => checkHeaders(['Filter: custom_variables ~ X y'], false, roles('configuration_information'))).not.toThrow()
    expect(checkHeaders(['Stats: state = 0', 'Stats: state = 1', 'StatsOr: 2', 'Stats: max last_check', 'Stats: sum state'], true, roles())).toEqual(['add', 'max', 'add'])
    expect(() => checkHeaders(['Stats: avg latency'], true, roles())).toThrow()
    expect(() => checkColumns(['name', 'check_command'], roles())).toThrow()
    expect(() => checkColumns(['name', 'state'], roles())).not.toThrow()
    // A contact's own details, also where another table brings them along; a host's address is not one.
    for (const column of ['email', 'pager', 'address1', 'current_contact_email', 'current_contact_pager', 'current_contact_address3', 'current_contact_host_notification_period']) {
      expect(() => checkColumns([column], roles()), column).toThrow(/configuration_information/)
      expect(() => checkColumns([column], roles('configuration_information')), column).not.toThrow()
    }
    expect(() => checkColumns(['address', 'host_address', 'current_contact_name', 'current_contact_alias'], roles())).not.toThrow()
    expect(() => checkColumns(['name\nCOMMAND'], roles())).toThrow()
  })
})

describe('commands', () => {
  const check = (name: string, ...args: string[]) => checkCommand(name, args, 'ann', 100)

  it('are checked argument by argument, and signed by the user', () => {
    const ack = check('ACKNOWLEDGE_SVC_PROBLEM', 'web1', 'http', '2', '1', '1', 'someone else', 'on it; looking')
    expect(ack.line).toBe('[100] ACKNOWLEDGE_SVC_PROBLEM;web1;http;2;1;1;ann;on it; looking')
    expect(ack.target).toEqual({ kind: 'service', host: 'web1', service: 'http' })
    expect(isService(ack.target)).toBe(true)

    expect(() => check('ACKNOWLEDGE_SVC_PROBLEM', 'web1;x', 'http', '2', '1', '1', 'a', 'b')).toThrow()
    expect(() => check('ACKNOWLEDGE_SVC_PROBLEM', 'web1', 'http', 'two', '1', '1', 'a', 'b')).toThrow()
    expect(() => check('ACKNOWLEDGE_SVC_PROBLEM', 'web1', 'http', '2', 'yes', '1', 'a', 'b')).toThrow()
    expect(() => check('ADD_HOST_COMMENT', 'web1', '1', 'a', 'line\nSHUTDOWN_PROGRAM')).toThrow()
    expect(() => check('SHUTDOWN_PROGRAM')).toThrow()
    expect(() => check('constructor')).toThrow()
    expect(() => check('DEL_HOST_COMMENT')).toThrow()
    expect(() => checkCommand('ADD_HOST_COMMENT', ['web1', '1', 'a', 'b'], 'an;n', 1)).toThrow()

    expect(check('DEL_SVC_DOWNTIME', '7').target).toEqual({ kind: 'downtime', id: 7, service: true })
    expect(() => check('DEL_SVC_DOWNTIME', '7 OR 1')).toThrow()
    expect(check('SCHEDULE_HOST_SVC_DOWNTIME', 'web1', '10', '20', '1', '0', '0', 'x', 'work').target).toEqual({ kind: 'host', host: 'web1' })
  })
})

/** A backend that answers from a list, and remembers what it was asked. */
function fake(name: string, answers: (request: string) => unknown[][], enforces = true): Backend & { asked: string[]; sent: string[] } {
  const asked: string[] = []
  const sent: string[] = []
  return {
    name,
    asked,
    sent,
    query: async (request) => {
      asked.push(request)
      return answers(request)
    },
    command: async (line) => void sent.push(line),
    enforcesAuth: async () => enforces,
  }
}

describe('queries over backends', () => {
  it('take a big answer, sorted, without running out of stack', async () => {
    // The log, sorted, comes whole: 200000 rows went past what a spread takes.
    const big: Backend = { name: 'big', query: async () => Array.from({ length: 200_000 }, (_, n) => [n % 997, `line ${n}`]), command: async () => undefined, enforcesAuth: async () => false }
    const answer = await rows([big], 'admin', new Set(['all_hosts', 'all_services', 'system_information']) as never, { table: 'log', columns: ['time', 'message'], sort: [{ column: 'time', desc: true }], limit: 3 })
    expect(answer.total).toBe(200_000)
    expect(answer.rows.map((r) => r.time)).toEqual([996, 996, 996])
  })

  it('merge, sort and cut pages', async () => {
    expect(merge(merge([], [1, 5, 5], ['add', 'min', 'max']), [2, 3, 9], ['add', 'min', 'max'])).toEqual([3, 3, 9])
    expect(compare(2, 10)).toBeLessThan(0)
    expect(compare('b', 'a')).toBeGreaterThan(0)
    expect(limits('hosts', { kind: 'all' }, 'ann')).toBe('')
    expect(limits('hosts', { kind: 'limited' }, 'ann')).toBe('AuthUser: ann\n')
    expect(limits('log', { kind: 'limited' }, 'ann')).toContain('Filter: class = 1\n')

    const a = fake('a', () => [['web2', 1], ['db1', 0]])
    const b = fake('b', () => [['app1', 2], ['web1', 0]])
    const page = await rows([a, b], 'ann', roles(), { table: 'hosts', columns: ['name', 'state'], sort: [{ column: 'name' }], offset: 1, limit: 2 })
    expect(page.rows).toEqual([
      { name: 'db1', state: 0, backend: 'a' },
      { name: 'web1', state: 0, backend: 'b' },
    ])
    expect(page.total).toBe(4)
    expect(a.asked[0]).toBe('GET hosts\nColumns: name state\nAuthUser: ann\n')
  })

  it('do not ask a backend that cannot limit a limited user', async () => {
    const open = fake('open', () => [['web1']], false)
    const limited = await rows([open], 'ann', roles(), { table: 'hosts', columns: ['name'] })
    expect(limited.rows).toEqual([])
    expect(limited.errors.open).toContain('does not limit')
    expect(open.asked).toEqual([])
    const all = await rows([open], 'ann', roles('all_hosts'), { table: 'hosts', columns: ['name'] })
    expect(all.rows).toHaveLength(1)
    expect(open.asked[0]).not.toContain('AuthUser')
  })

  it('add up grouped stats', async () => {
    const a = fake('a', () => [['web', 2, 7], ['db', 1, 3]])
    const b = fake('b', () => [['web', 5, 9]])
    const answer = await stats([a, b], 'ann', roles('all_hosts'), { table: 'services', group_by: ['host_groups'], headers: ['Stats: state = 0', 'Stats: max last_check'] })
    expect(answer.groups).toEqual([
      { key: ['db'], values: [1, 3] },
      { key: ['web'], values: [7, 9] },
    ])
    await expect(stats([a], 'ann', roles(), { table: 'status', headers: ['Stats: program_start > 0'] })).rejects.toThrow('system_information')
  })
})

describe('the HTTP side', () => {
  function site(enforces = true) {
    const backend = fake(
      'site',
      (request) => {
        if (request.startsWith('GET contactgroups')) return [['admins', ['ann']]]
        if (request.startsWith('GET contacts')) return [[request.includes('name = ann') || request.includes('name = ops') ? 1 : 0]]
        if (request.includes('AuthUser: ops') && request.includes('Stats:')) return [[request.includes('web1') ? 1 : 0]]
        if (request.startsWith('GET status')) return [['1.5.2', '1.5.1', 1]]
        return [['web1']]
      },
      enforces,
    )
    const store = new Store(':memory:')
    const app = buildApp({
      backends: [backend],
      store,
      events: new Events([]),
      roles: new RolesConfig({ authorized_contactgroup_for_all_hosts: ['admins'], authorized_for_all_host_commands: ['ann'], authorized_for_read_only: ['guest'] }),
      limiter: new Limiter(),
      cookieSecure: false,
    })
    const as = (user: string) => ({ Authorization: `Bearer ${store.newToken(user, 't').token}`, 'Content-Type': 'application/json' })
    const post = (path: string, user: string, body: unknown) => app.request(path, { method: 'POST', headers: as(user), body: JSON.stringify(body) })
    return { app, backend, store, as, post }
  }

  it("serves the interface's files, and 404 for a file of the build that is not there", async () => {
    const root = mkdtempSync(join(tmpdir(), 'nuthatch-web-'))
    mkdirSync(join(root, 'assets'))
    writeFileSync(join(root, 'index.html'), '<!doctype html>')
    writeFileSync(join(root, 'assets', 'app-1234.js'), 'console.log(1)')
    writeFileSync(join(root, 'favicon.svg'), '<svg/>')
    const app = buildApp({ backends: [], store: new Store(':memory:'), events: new Events([]), roles: new RolesConfig({}), limiter: new Limiter(), cookieSecure: false, webRoot: root })
    const got = async (path: string) => {
      const answer = await app.request(path)
      return [answer.status, (answer.headers.get('content-type') ?? '').split(';')[0]]
    }
    expect(await got('/assets/app-1234.js')).toEqual([200, 'text/javascript'])
    expect(await got('/favicon.svg')).toEqual([200, 'image/svg+xml'])
    // Gone after an update: not index.html in its place.
    expect(await got('/assets/app-old.js')).toEqual([404, 'text/plain'])
    expect(await got('/icon-old.png')).toEqual([404, 'text/plain'])
    // The router's pages, a host with dots in its name among them.
    expect(await got('/problems')).toEqual([200, 'text/html'])
    expect(await got('/host/site/web1.example.test')).toEqual([200, 'text/html'])
  })

  it('knows nobody without a login', async () => {
    const { app } = site()
    expect((await app.request('/api/v1/session')).status).toBe(401)
    expect((await app.request('/api/v1/query', { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await app.request('/api/v1/session', { headers: { Authorization: 'Bearer nh_wrong' } })).status).toBe(401)
  })

  it('lets a listed tailnet login in without a password, through a session of its own', async () => {
    const backend = fake('site', (request) => (request.startsWith('GET status') ? [['1.5.2', '1.5.1', 1]] : [['web1']]))
    const store = new Store(':memory:')
    const app = buildApp({
      backends: [backend],
      store,
      events: new Events([]),
      roles: new RolesConfig({ authorized_for_all_hosts: ['ann', 'bob'] }),
      limiter: new Limiter(),
      cookieSecure: true,
      tailscaleUsers: tailnetUsers({ users: { 'Ann@Example.test': 'ann', 'bob@example.test': 'bob' } }),
    })
    const tailnet = (login: string, more: Record<string, string> = {}) => ({ 'Tailscale-User-Login': login, ...more })
    const cookieOf = (response: Response) => response.headers.get('set-cookie')?.match(/nuthatch_session=([^;]*)/)?.[1] ?? ''

    // A listed login, in any case, gets a session: its cookie and CSRF value.
    const first = await app.request('/api/v1/session', { headers: tailnet('ann@example.test') })
    expect(first.status).toBe(200)
    const session = (await first.json()) as { user: string; csrf: string; by_tailnet: boolean }
    expect(session).toMatchObject({ user: 'ann', by_tailnet: true })
    expect(first.headers.get('set-cookie')).toContain('Secure')
    const cookie = cookieOf(first)
    expect(store.session(cookie)?.user).toBe('ann')

    // What changes things still needs the CSRF value: a page of another
    // site cannot send it, though the tailnet identity comes along.
    const query = (headers: Record<string, string>) =>
      app.request('/api/v1/query', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ table: 'hosts', columns: ['name'] }) })
    expect((await query(tailnet('ann@example.test'))).status).toBe(403)
    expect((await query(tailnet('ann@example.test', { Cookie: `nuthatch_session=${cookie}` }))).status).toBe(403)
    const ok = await query(tailnet('ann@example.test', { Cookie: `nuthatch_session=${cookie}`, 'X-Nuthatch-CSRF': session.csrf }))
    expect(ok.status).toBe(200)
    expect(ok.headers.get('set-cookie')).toBeNull()

    // Someone else on the same browser: ann's session ends, bob's begins.
    const other = await app.request('/api/v1/session', { headers: tailnet('bob@example.test', { Cookie: `nuthatch_session=${cookie}` }) })
    expect(((await other.json()) as { user: string }).user).toBe('bob')
    expect(store.session(cookie)).toBeNull()

    // An unlisted login, or none, is asked to log in as before.
    expect((await app.request('/api/v1/session', { headers: tailnet('eve@example.test') })).status).toBe(401)
    expect((await app.request('/api/v1/session', { headers: tailnet('') })).status).toBe(401)
    // A password session is not by the tailnet.
    const { cookie: byPassword } = store.newSession('ann')
    const plain = await app.request('/api/v1/session', { headers: { Cookie: `nuthatch_session=${byPassword}` } })
    expect(((await plain.json()) as { by_tailnet: boolean }).by_tailnet).toBe(false)
    // A token says who it is for, whatever the tailnet says.
    const token = store.newToken('bob', 'phone').token
    const byToken = await app.request('/api/v1/session', { headers: tailnet('ann@example.test', { Authorization: `Bearer ${token}` }) })
    expect(((await byToken.json()) as { user: string }).user).toBe('bob')
  })

  it('reads the [tailscale] table strictly', () => {
    expect(tailnetUsers({ users: { 'A@x.test': 'ann' } }).get('a@x.test')).toBe('ann')
    expect(() => tailnetUsers({ users: { 'a@x.test': 'ann' }, trust_all: true })).toThrow(/no setting trust_all/)
    expect(() => tailnetUsers({ users: ['a@x.test'] })).toThrow(/table of tailnet logins/)
    expect(() => tailnetUsers({ users: { 'a b': 'ann' } })).toThrow(/no tailnet login/)
    expect(() => tailnetUsers({ users: { 'a@x.test': 'ann;x' } })).toThrow(/user's name/)
  })

  it('lets a user a proxy names in without a password, only with the proxy\'s secret', async () => {
    const backend = fake('site', (request) => (request.startsWith('GET status') ? [['1.5.2', '1.5.1', 1]] : [['web1']]))
    const store = new Store(':memory:')
    const SECRET = 'a'.repeat(40)
    const app = buildApp({
      backends: [backend],
      store,
      events: new Events([]),
      roles: new RolesConfig({ authorized_for_all_hosts: ['*'] }),
      limiter: new Limiter(),
      cookieSecure: true,
      proxyLogin: proxyLogin({ name: 'Authentik', user_header: 'X-Authentik-Username', secret_file: 'secret' }, () => `${SECRET}\n`),
    })
    const proxy = (user: string, more: Record<string, string> = {}) => ({ 'X-Authentik-Username': user, 'X-Nuthatch-Proxy-Auth': SECRET, ...more })
    const cookieOf = (response: Response) => response.headers.get('set-cookie')?.match(/nuthatch_session=([^;]*)/)?.[1] ?? ''

    // The proxy's user, with its secret, gets a session: cookie and CSRF value.
    const first = await app.request('/api/v1/session', { headers: proxy('ann') })
    expect(first.status).toBe(200)
    const session = (await first.json()) as { user: string; csrf: string; by_proxy: string; by_tailnet: boolean }
    expect(session).toMatchObject({ user: 'ann', by_proxy: 'Authentik', by_tailnet: false })
    const cookie = cookieOf(first)
    expect(store.session(cookie)?.user).toBe('ann')

    // What changes things still needs the CSRF value.
    const query = (headers: Record<string, string>) =>
      app.request('/api/v1/query', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ table: 'hosts', columns: ['name'] }) })
    expect((await query(proxy('ann', { Cookie: `nuthatch_session=${cookie}` }))).status).toBe(403)
    expect((await query(proxy('ann', { Cookie: `nuthatch_session=${cookie}`, 'X-Nuthatch-CSRF': session.csrf }))).status).toBe(200)

    // Without the secret, or with another, the header names nobody.
    expect((await app.request('/api/v1/session', { headers: { 'X-Authentik-Username': 'ann' } })).status).toBe(401)
    expect((await app.request('/api/v1/session', { headers: proxy('ann', { 'X-Nuthatch-Proxy-Auth': 'b'.repeat(40) }) })).status).toBe(401)
    expect((await app.request('/api/v1/session', { headers: { 'X-Nuthatch-Proxy-Auth': SECRET } })).status).toBe(401)
    // A name that cannot be a user's is nobody.
    expect((await app.request('/api/v1/session', { headers: proxy('ann;bob') })).status).toBe(401)

    // Someone else on the same browser: ann's session ends, bob's begins.
    const other = await app.request('/api/v1/session', { headers: proxy('bob', { Cookie: `nuthatch_session=${cookie}` }) })
    expect(((await other.json()) as { user: string }).user).toBe('bob')
    expect(store.session(cookie)).toBeNull()

    // A token says who it is for, whatever the proxy says.
    const token = store.newToken('bob', 'phone').token
    const byToken = await app.request('/api/v1/session', { headers: proxy('ann', { Authorization: `Bearer ${token}` }) })
    expect(((await byToken.json()) as { user: string; by_proxy?: string }).user).toBe('bob')
  })

  it('reads the [proxy_login] table strictly', () => {
    const secret = () => 'x'.repeat(32)
    const good = { name: 'Authentik', user_header: 'X-Authentik-Username', secret_file: 'f' }
    expect(proxyLogin(good, secret)).toMatchObject({ name: 'Authentik', userHeader: 'x-authentik-username', secretHeader: 'x-nuthatch-proxy-auth' })
    expect(proxyLogin({ ...good, secret_header: 'X-Caddy-Secret' }, secret).secretHeader).toBe('x-caddy-secret')
    expect(() => proxyLogin({ ...good, trust_all: true }, secret)).toThrow(/no setting trust_all/)
    expect(() => proxyLogin({ ...good, name: '' }, secret)).toThrow(/who signs users in/)
    expect(() => proxyLogin({ ...good, user_header: 'X Bad' }, secret)).toThrow(/header's name/)
    expect(() => proxyLogin({ ...good, user_header: 'Authorization' }, secret)).toThrow(/something else/)
    expect(() => proxyLogin({ ...good, secret_header: 'x-authentik-username' }, secret)).toThrow(/two headers/)
    expect(() => proxyLogin({ name: 'A', user_header: 'X-U' }, secret)).toThrow(/secret_file/)
    expect(() => proxyLogin(good, () => 'short')).toThrow(/at least 32/)
    expect(() => proxyLogin(good, () => 'has a space in it, and is long enough')).toThrow(/one word/)
  })

  it('asks for the CSRF value with a cookie, not with a token', async () => {
    const { app, store } = site()
    const { cookie, session } = store.newSession('ann')
    const call = (headers: Record<string, string>) =>
      app.request('/api/v1/query', { method: 'POST', headers: { Cookie: `nuthatch_session=${cookie}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ table: 'hosts', columns: ['name'] }) })
    expect((await call({})).status).toBe(403)
    expect((await call({ 'X-Nuthatch-CSRF': 'guess' })).status).toBe(403)
    expect((await call({ 'X-Nuthatch-CSRF': session.csrf })).status).toBe(200)
  })

  it('sends a command only for what the user sees, and writes it down', async () => {
    const { post, backend, store } = site()
    const comment = (host: string) => ({ backend: 'site', command: 'ADD_HOST_COMMENT', args: [host, '1', 'x', 'hello'] })
    expect((await post('/api/v1/command', 'ops', comment('web1'))).status).toBe(200)
    expect((await post('/api/v1/command', 'ops', comment('db1'))).status).toBe(403)
    expect((await post('/api/v1/command', 'ann', comment('db1'))).status).toBe(200)
    expect((await post('/api/v1/command', 'guest', comment('web1'))).status).toBe(403)
    expect((await post('/api/v1/command', 'stranger', comment('web1'))).status).toBe(403)
    expect((await post('/api/v1/command', 'ann', { backend: 'site', command: 'SHUTDOWN_PROGRAM', args: [] })).status).toBe(400)
    expect(backend.sent.map((line) => line.replace(/^\[\d+\] /, ''))).toEqual(['ADD_HOST_COMMENT;web1;1;ops;hello', 'ADD_HOST_COMMENT;db1;1;ann;hello'])
    expect(store.auditTail(10).filter((row) => row.action === 'command refused')).toHaveLength(3)
  })

  it('sends nothing for a limited user to an engine that does not limit', async () => {
    const { post, backend } = site(false)
    const comment = { backend: 'site', command: 'ADD_HOST_COMMENT', args: ['web1', '1', 'x', 'hello'] }
    expect((await post('/api/v1/command', 'ops', comment)).status).toBe(403)
    expect((await post('/api/v1/command', 'ann', comment)).status).toBe(200)
    expect(backend.sent).toHaveLength(1)
  })

  it('refuses what is not a query', async () => {
    const { post } = site()
    expect((await post('/api/v1/query', 'ann', { table: 'hosts', columns: ['name'], headers: ['AuthUser: root'] })).status).toBe(400)
    expect((await post('/api/v1/query', 'ann', { table: 'contacts', columns: ['name'] })).status).toBe(403)
    expect((await post('/api/v1/query', 'ann', ['not', 'an', 'object'])).status).toBe(400)
    expect((await post('/api/v1/nothing', 'ann', {})).status).toBe(404)
  })
})


describe('object files', () => {
  it('are read definition by definition', () => {
    const definitions = parseObjects('# top\ndefine host {\n  host_name web1 ; the name\n  alias   A  host\n}\ndefine service{\nuse x\n}\n')
    expect(definitions).toEqual([
      { type: 'host', attrs: [['host_name', 'web1'], ['alias', 'A  host']] },
      { type: 'service', attrs: [['use', 'x']] },
    ])
    expect(writeObjects(definitions.slice(0, 1), 'by a test')).toBe('# by a test\ndefine host {\n    host_name  web1\n    alias      A  host\n}\n')
  })

  it('map paths of an engine in a container, and lead a main config to a copy', () => {
    const paths = new PathMap({ '/site': '/home/x/dev' })
    expect(paths.toLocal('/site/objects.cfg')).toBe('/home/x/dev/objects.cfg')
    expect(paths.toEngine('/home/x/dev/run/a')).toBe('/site/run/a')
    expect(paths.toLocal('/sitemap')).toBe('/sitemap')
    const main = { lines: ['cfg_file=objects.cfg', 'cfg_dir=/etc/n/managed/', 'log_file=x.log', 'resource_file = r.cfg'], engineDir: '/etc/n', files: [], dirs: [] }
    expect(mainWith(main, '/etc/n/managed', '/tmp/copy').split('\n')).toEqual(['cfg_file=/etc/n/objects.cfg', 'cfg_dir=/tmp/copy', 'log_file=x.log', 'resource_file = /etc/n/r.cfg'])
  })

  it('leaves a group file changed by hand alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuthatch-cfg-'))
    const managed = join(dir, 'managed')
    mkdirSync(managed)
    writeFileSync(join(dir, 'naemon.cfg'), `cfg_dir=${managed}\n`)
    const hand = 'define hostgroup {\n hostgroup_name web\n members a\n notes_url http://x\n}\n'
    writeFileSync(join(managed, groupFile('hostgroup', 'web')), hand)
    const backend = { name: 'site', query: async () => [], command: async () => undefined, enforcesAuth: async () => true } as unknown as Backend
    const admin = new ConfigAdmin(backend, { dir: managed, main: join(dir, 'naemon.cfg'), verify: ['true'], paths: new PathMap({}) })
    const state = await admin.state()
    expect(state.unreadable.map((u) => u.file)).toEqual([groupFile('hostgroup', 'web')])
    await expect(admin.change(state.revision, { kind: 'put-group', group: { type: 'hostgroup', name: 'web', members: ['b'] } } as never, false)).rejects.toThrow(/already keeps/)
    expect(readFileSync(join(managed, groupFile('hostgroup', 'web')), 'utf8')).toBe(hand)
  })

  it('finds templates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuthatch-cfg-'))
    writeFileSync(join(dir, 'a.cfg'), 'define host {\n name generic-host\n register 0\n}\ndefine host {\n host_name real\n}\ndefine service {\n name generic-service\n register 0\n}\n')
    expect(templates([join(dir, 'a.cfg'), join(dir, 'missing.cfg')], 'host')).toEqual(['generic-host'])
    expect(templates([join(dir, 'a.cfg')], 'service')).toEqual(['generic-service'])
    rmSync(dir, { recursive: true })
  })
})

describe('a host to write', () => {
  const choices = { commands: ['check_ping'], contacts: ['ann'], contactgroups: ['admins'], hostgroups: ['web'], servicegroups: [] }
  const known = { host: ['generic-host'], service: ['generic-service'] }
  const host = {
    name: 'web9',
    address: '192.0.2.9',
    use: 'generic-host',
    hostgroups: ['web'],
    contacts: [],
    contact_groups: ['admins'],
    services: [{ description: 'ping', use: 'generic-service', check_command: 'check_ping!100,20%!500,60%', servicegroups: [], contacts: ['ann'], contact_groups: [] }],
  }

  it('refuses a value that would join the next line', () => {
    expect(() => checkHost({ ...host, alias: 'web nine\\' }, choices, known)).toThrow(/at the end/)
  })

  it('goes into a file and comes back the same', () => {
    const checked = checkHost(host, choices, known)
    const text = hostFile(checked)
    expect(text).toContain('define host {\n    host_name       web9\n    use             generic-host\n')
    expect(text).toContain('    check_command        check_ping!100,20%!500,60%\n')
    expect(readHostFile(text)).toEqual(JSON.parse(JSON.stringify(checked)))
  })

  it('keeps contacts, with checkd digests', () => {
    const timed = { ...choices, commands: ['notify', 'digest'], timeperiods: ['24x7'] }
    const given = {
      name: 'ann', alias: 'Ann', email: 'ann@example.test', host_notification_period: '24x7', service_notification_period: '24x7',
      host_notification_options: 'd,u,r', service_notification_options: 'wcr', host_notification_commands: ['notify'], service_notification_commands: ['notify'],
      digest: { command: 'digest', wait: 60 },
    }
    const contact = checkContact(given, timed, true)
    expect(contact.service_notification_options).toBe('w,c,r')
    const text = contactText(contact)
    expect(text).toMatch(/_CHECKD_DIGEST_COMMAND\s+digest/)
    expect(readContactFile(text)).toEqual(JSON.parse(JSON.stringify(contact)))
    for (const bad of [{ email: 'not an address' }, { host_notification_period: 'never' }, { host_notification_options: 'x' }, { service_notification_commands: [] }, { digest: { command: 'nosuch' } }, { digest: { command: 'digest', wait: 0 } }]) {
      expect(() => checkContact({ ...given, ...bad }, timed, true), JSON.stringify(bad)).toThrow()
    }
    expect(() => checkContact(given, timed, false)).toThrow(/only checkd/)
    // Reached by nuthatch: its no-op command, which makes the engine log notifications.
    const withNotify = { ...timed, commands: [...timed.commands, 'nuthatch_notify'] }
    const reached = checkContact({ ...given, digest: undefined, host_notification_commands: [], service_notification_commands: ['notify'], reach: { ntfy: 'nuthatch-abcdefghijklmnopqrst' } }, withNotify, true)
    expect(reached.host_notification_commands).toEqual(['nuthatch_notify'])
    expect(reached.service_notification_commands).toEqual(['notify', 'nuthatch_notify'])
    // Not reached any more: the no-op goes, and a way or a command is needed.
    expect(() => checkContact({ ...given, digest: undefined, host_notification_commands: ['nuthatch_notify'] }, withNotify, true)).toThrow(/a way to reach them/)
    expect(catalogueFile('$USER1$', true)).toMatch(/nuthatch_notify\s+command_line\s+checkd:dummy 0/)
    expect(catalogueFile('$USER1$', false)).toMatch(/nuthatch_notify\s+command_line\s+\/bin\/true/)
  })

  it('keeps groups, in files no host can have', () => {
    const hosts = checkGroup({ type: 'hostgroup', name: 'web', alias: 'Web servers', members: ['web1', 'web2', 'web1'] })
    expect(hosts.members).toEqual(['web1', 'web2'])
    expect(groupFile('hostgroup', 'web')).toBe('_hostgroup-web.cfg')
    expect(readGroupFile(groupText(hosts))).toEqual(hosts)
    const services = checkGroup({ type: 'servicegroup', name: 'disks', members: ['web1/disk /', 'db1/disk /var'] })
    expect(groupText(services)).toMatch(/members\s+web1,disk \/,db1,disk \/var/)
    expect(readGroupFile(groupText(services))).toEqual(services)
    for (const bad of [{ type: 'contactgroup', name: 'x' }, { type: 'hostgroup', name: 'a b' }, { type: 'hostgroup', name: 'x', members: ['a;b'] }, { type: 'servicegroup', name: 'x', members: ['web1'] }, { type: 'hostgroup', name: 'x', alias: 'a\n}' }]) {
      expect(() => checkGroup(bad), JSON.stringify(bad)).toThrow()
    }
    expect(() => readGroupFile(groupText(hosts).replace('alias', 'notes x\n    alias'))).toThrow(/does not edit/)
  })

  it('has services that take passive results and services that stand for others', () => {
    const service = (more: Record<string, unknown>) => ({ description: 'x', use: 'generic-service', servicegroups: [], contacts: [], contact_groups: [], ...more })
    const withServices = (...services: unknown[]) => ({ ...host, services })
    const checked = checkHost(
      withServices(
        service({ description: 'backup', check_command: 'check_ping', passive: { token: '', every: 90000 } }),
        service({ description: 'kept', passive: { token: 'abcdefghijklmnop' } }),
        service({ description: 'site', aggregate: { members: ['web*/http', '@web', 'db1/disk space'], min: '2' } }),
      ),
      choices,
      known,
    )
    const [backup, kept, site] = checked.services
    // A token is made here; what the service is decides its command.
    expect(backup?.passive?.token).toMatch(/^[0-9a-f]{32}$/)
    expect(backup?.passive?.every).toBe(90000)
    expect(backup?.check_command).toBe('nuthatch_passive')
    expect(kept?.passive).toEqual({ token: 'abcdefghijklmnop' })
    expect(site?.check_command).toBe("nuthatch_aggregate!--min 2 web*/http @web 'db1/disk space'")
    const text = hostFile(checked)
    expect(text).toMatch(/check_freshness\s+1/)
    expect(text).toMatch(/freshness_threshold\s+90000/)
    expect(text).toContain('_CHECKD_PASSIVE_TOKEN')
    expect(text).toMatch(/active_checks_enabled\s+0/)
    expect(readHostFile(text)).toEqual(JSON.parse(JSON.stringify(checked)))
    expect(aggregateOf(aggregateArgs({ members: ['a', 'b/d e'], min: '50%' }))).toEqual({ members: ['a', 'b/d e'], min: '50%' })

    const bad = (more: Record<string, unknown>, extras = true) => () => checkHost(withServices(service(more)), choices, known, extras)
    expect(bad({ passive: { token: 'short' } })).toThrow(/token/)
    expect(bad({ passive: { token: '', every: 5 } })).toThrow(/60 seconds/)
    expect(bad({ aggregate: { members: [] } })).toThrow(/members/)
    expect(bad({ aggregate: { members: ['web1!x'] } })).toThrow(/not a member/)
    expect(bad({ aggregate: { members: ["a'; rm"] } })).toThrow(/not a member/)
    expect(bad({ aggregate: { members: ['a'], min: 'most' } })).toThrow(/number/)
    expect(bad({ passive: { token: '' }, aggregate: { members: ['a'] } })).toThrow(/not both/)
    // A downtime that comes round: a timeperiod the engine has, on checkd only.
    const timed = { ...choices, timeperiods: ['nights'] }
    const round = checkHost({ ...host, downtime_period: 'nights', services: [service({ downtime_period: 'nights' })] }, timed, known)
    expect(hostFile(round)).toMatch(/_CHECKD_DOWNTIME_PERIOD\s+nights[\s\S]*_CHECKD_DOWNTIME_PERIOD\s+nights/)
    expect(readHostFile(hostFile(round))).toEqual(JSON.parse(JSON.stringify(round)))
    expect(() => checkHost({ ...host, downtime_period: 'never-heard-of' }, timed, known)).toThrow(/no timeperiod/)
    expect(() => checkHost({ ...host, downtime_period: 'nights' }, timed, known, false)).toThrow(/only checkd/)
    // Only checkd has them.
    expect(bad({ passive: { token: '' } }, false)).toThrow(/only checkd/)
    // A file with such settings on a service of another kind is not nuthatch's to edit.
    expect(() => readHostFile(hostFile(checkHost(host, choices, known)).replace('check_command ', '_CHECKD_PASSIVE_TOKEN abcdefghijklmnop\n    check_command '))).toThrow(/does not edit/)
  })

  it('cannot carry a definition of its own, or what the engine has not', () => {
    const bad = (change: Record<string, unknown>) => () => checkHost({ ...host, ...change }, choices, known)
    expect(bad({ alias: 'x\n}\ndefine command {' })).toThrow()
    expect(bad({ notes: 'a ; b' })).toThrow()
    expect(bad({ name: '../etc' })).toThrow()
    expect(bad({ name: 'a b' })).toThrow()
    expect(bad({ address: '192.0.2.9 extra' })).toThrow()
    expect(bad({ use: 'other' })).toThrow()
    expect(bad({ check_command: 'rm!-rf' })).toThrow()
    expect(bad({ hostgroups: ['web,db'] })).toThrow()
    expect(bad({ contacts: ['nobody'] })).toThrow()
    expect(bad({ services: [{ ...host.services[0], description: 'x\ny' }] })).toThrow()
    expect(bad({ services: [host.services[0], host.services[0]] })).toThrow()
  })

  it('is left alone when a hand changed its file beyond what is edited', () => {
    expect(() => readHostFile('define host {\n host_name a\n use t\n address x\n max_check_attempts 9\n}\n')).toThrow('max_check_attempts')
    expect(() => readHostFile('define host {\n host_name a\n}\ndefine host {\n host_name b\n}\n')).toThrow('exactly one host')
    expect(() => readHostFile('define host {\n host_name a\n}\ndefine service {\n host_name b\n service_description s\n}\n')).toThrow('another host')
  })
})

describe('dashboards', () => {
  it('open at the start: a user’s own, else the site’s that config_edit chose, when they may see it', async () => {
    const store = new Store(':memory:')
    const app = buildApp({ backends: [], store, events: new Events([]), roles: new RolesConfig({ authorized_for_config_edit: ['ann'] }), limiter: new Limiter(), cookieSecure: false })
    const as = (user: string) => {
      const token = store.newToken(user, 't').token
      return (method: string, path: string, body?: unknown) =>
        app.request(path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    }
    const [ann, bob] = [as('ann'), as('bob')]
    const make = async (call: typeof ann, title: string, shared: boolean) => ((await (await call('POST', '/api/v1/dashboards', { title, shared, widgets: [] })).json()) as { id: number }).id
    const [wall, notes, mine] = [await make(ann, 'Wall', true), await make(ann, 'Notes', false), await make(bob, 'Mine', false)]
    const start = async (call: typeof ann) => {
      const s = (await (await call('GET', '/api/v1/session')).json()) as { start?: unknown; site_start?: unknown }
      return { start: s.start, site_start: s.site_start }
    }
    expect(await start(bob)).toEqual({ start: undefined, site_start: undefined })

    // Each chooses their own, among those they may see.
    expect((await bob('PUT', '/api/v1/start', { dashboard: mine })).status).toBe(200)
    expect(await start(bob)).toEqual({ start: { id: mine, mine: true }, site_start: undefined })
    expect((await bob('PUT', '/api/v1/start', { dashboard: notes })).status).toBe(400)
    expect((await bob('PUT', '/api/v1/start', { dashboard: 'x' })).status).toBe(400)

    // Everyone's: config_edit only, and only a shared one.
    expect((await bob('PUT', '/api/v1/start', { dashboard: mine, everyone: true })).status).toBe(403)
    expect((await ann('PUT', '/api/v1/start', { dashboard: notes, everyone: true })).status).toBe(400)
    expect((await ann('PUT', '/api/v1/start', { dashboard: wall, everyone: true })).status).toBe(200)
    expect(store.auditTail(3).find((a) => a.action === 'start dashboard')?.detail).toBe('Wall for everyone')
    // A user's own comes first; without it, the site's.
    expect(await start(bob)).toEqual({ start: { id: mine, mine: true }, site_start: wall })
    await bob('PUT', '/api/v1/start', { dashboard: null })
    expect(await start(bob)).toEqual({ start: { id: wall, mine: false }, site_start: wall })
    // One they may no longer see, or that is gone, is passed over.
    const body = ((await (await ann('GET', `/api/v1/dashboards/${wall}`)).json()) as Record<string, unknown>)
    expect((await ann('PUT', `/api/v1/dashboards/${wall}`, { ...body, shared: false })).status).toBe(200)
    expect(await start(bob)).toEqual({ start: undefined, site_start: wall })
    expect(await start(ann)).toEqual({ start: { id: wall, mine: false }, site_start: wall })
    await ann('DELETE', `/api/v1/dashboards/${wall}`)
    expect(await start(ann)).toEqual({ start: undefined, site_start: wall })
    await ann('PUT', '/api/v1/start', { dashboard: null, everyone: true })
    expect(await start(ann)).toEqual({ start: undefined, site_start: undefined })

    // The one each opened last, while they may see it.
    const last = async (call: typeof ann) => ((await (await call('GET', '/api/v1/session')).json()) as { last_dashboard?: number }).last_dashboard
    expect(await last(bob)).toBe(undefined)
    await bob('GET', `/api/v1/dashboards/${mine}`)
    expect(await last(bob)).toBe(mine)
    await bob('GET', `/api/v1/dashboards/${notes}`)
    expect(await last(bob)).toBe(mine)
    const shown = await make(ann, 'Shown', true)
    await bob('GET', `/api/v1/dashboards/${shown}`)
    expect(await last(bob)).toBe(shown)
    await ann('DELETE', `/api/v1/dashboards/${shown}`)
    expect(await last(bob)).toBe(undefined)
    // One a wall turns to is not where they were.
    await bob('GET', `/api/v1/dashboards/${mine}`)
    const turned = await make(ann, 'Wall 2', true)
    await bob('GET', `/api/v1/dashboards/${turned}?seen=0`)
    expect(await last(bob)).toBe(mine)
    // Kept as plain text, cleared or not: read back without an error.
    await bob('PUT', '/api/v1/start', { dashboard: null })
    const pref = await bob('GET', '/api/v1/prefs/start')
    expect([pref.status, await pref.json()]).toEqual([200, null])
    expect(await (await bob('GET', '/api/v1/prefs/last-dashboard')).json()).toBe(mine)
  })

  it('have subjects at the top, panels that follow them, and read those kept before subjects', async () => {
    const store = new Store(':memory:')
    const app = buildApp({ backends: [], store, events: new Events([]), roles: new RolesConfig(), limiter: new Limiter(), cookieSecure: false })
    const token = store.newToken('ann', 't').token
    const call = (method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const at = (y: number) => ({ x: 0, y, w: 6, h: 3 })
    const draft = {
      title: 'Subjects',
      subjects: [{ kind: 'host', backend: 'a', host: 'web1' }, { kind: 'hostgroup', name: 'web' }, { kind: 'servicegroup', name: 'disks' }, { kind: 'any' }],
      widgets: [
        // What a following panel names of its own is not kept.
        { type: 'status', follows: true, hostgroup: 'dropped', layout: at(0) },
        { type: 'metric', follows: true, series: [{ backend: 'a', host: 'h', label: 'x' }], numbers: [{ service: 'Disk /', label: 'used' }, { label: 'rta' }], layout: at(3) },
        { type: 'problems', of: 'services', show: 'problems', servicegroup: 'disks', layout: at(6) },
        { type: 'log', lines: 'alerts', follows: true, layout: at(9) },
        { type: 'availability', servicegroup: 'disks', layout: at(12) },
      ],
    }
    const made = (await (await call('POST', '/api/v1/dashboards', draft)).json()) as { id: number; subjects: unknown; widgets: Record<string, unknown>[] }
    expect(made.subjects).toEqual(draft.subjects)
    expect(made.widgets.map(({ layout: _l, ...w }) => w)).toEqual([
      { type: 'status', follows: true },
      { type: 'metric', series: [], numbers: [{ service: 'Disk /', label: 'used' }, { label: 'rta' }], follows: true },
      { type: 'problems', of: 'services', show: 'problems', servicegroup: 'disks' },
      { type: 'log', lines: 'alerts', follows: true },
      { type: 'availability', servicegroup: 'disks' },
    ])
    expect((await call('POST', '/api/v1/dashboards', { ...draft, subjects: [{ kind: 'site' }] })).status).toBe(400)
    expect((await call('POST', '/api/v1/dashboards', { ...draft, subjects: [{ kind: 'host', host: 'h' }] })).status).toBe(400)
    expect((await call('POST', '/api/v1/dashboards', { ...draft, subjects: Array(21).fill({ kind: 'any' }) })).status).toBe(400)

    // Kept before subjects: read as now, and written as now when saved.
    const old = {
      range: '24h',
      choose_host: {},
      widgets: [
        { type: 'availability', of: { backend: '$host', host: '$host' }, layout: at(0) },
        { type: 'metric', series: [{ backend: '$host', host: '$host', service: 'Disk /', label: 'used' }], layout: at(3) },
        { type: 'metric', series: [{ backend: 'a', host: 'web1', label: 'rta' }], layout: at(6) },
      ],
    }
    const id = store.newDashboard('ann', 'One host', false, JSON.stringify(old))
    const read = (await (await call('GET', `/api/v1/dashboards/${id}`)).json()) as { subjects: unknown; choose_host?: unknown; widgets: Record<string, unknown>[] }
    expect([read.subjects, read.choose_host]).toEqual([[{ kind: 'any' }], undefined])
    expect(read.widgets.map(({ layout: _l, ...w }) => w)).toEqual([
      { type: 'availability', follows: true },
      { type: 'metric', series: [], follows: true, numbers: [{ service: 'Disk /', label: 'used' }] },
      { type: 'metric', series: [{ backend: 'a', host: 'web1', label: 'rta' }] },
    ])
    expect((await call('PUT', `/api/v1/dashboards/${id}`, { title: 'One host', shared: false, ...read })).status).toBe(200)
    expect(JSON.parse(store.dashboard('ann', id)!.body)).not.toHaveProperty('choose_host')
  })

  it('are the owner\'s to change, and everyone\'s to see when shared', async () => {
    const store = new Store(':memory:')
    const app = buildApp({ backends: [], store, events: new Events([]), roles: new RolesConfig(), limiter: new Limiter(), cookieSecure: false })
    const call = (user: string, method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { Authorization: `Bearer ${store.newToken(user, 't').token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const draft = { title: 'Mine', shared: false, range: '6h', choose_host: { hostgroup: 'web' }, widgets: [{ type: 'status', extra: 'dropped', layout: { x: 0, y: 0, w: 12, h: 3 } }, { type: 'status', of: { backend: 'a', host: '$host' }, layout: { x: 0, y: 3, w: 4, h: 3 } }] }
    const made = (await (await call('ann', 'POST', '/api/v1/dashboards', draft)).json()) as { id: number; widgets: unknown[]; owner: string; range: string; choose_host?: unknown; subjects: unknown }
    expect(made.owner).toBe('ann')
    expect(made.widgets[0]).toEqual({ type: 'status', layout: { x: 0, y: 0, w: 12, h: 3 } })
    // A host chosen at the top, from before subjects: an "any host" subject, and a panel that follows it.
    expect([made.range, made.choose_host, made.subjects]).toEqual(['6h', undefined, [{ kind: 'any', hostgroup: 'web' }]])
    expect(made.widgets[1]).toEqual({ type: 'status', follows: true, layout: { x: 0, y: 3, w: 4, h: 3 } })

    expect((await call('bob', 'GET', `/api/v1/dashboards/${made.id}`)).status).toBe(404)
    expect(await (await call('bob', 'GET', '/api/v1/dashboards')).json()).toEqual([])
    expect((await call('ann', 'PUT', `/api/v1/dashboards/${made.id}`, { ...draft, shared: true })).status).toBe(200)
    expect((await call('bob', 'GET', `/api/v1/dashboards/${made.id}`)).status).toBe(200)
    // Anyone changes a shared one, which stays shared; only its owner deletes it.
    const placed = { ...draft, title: 'changed by bob', shared: false, widgets: [{ type: 'metric', series: [{ backend: 'site', host: 'web1', label: 'rta' }], layout: { x: 6, y: 0, w: 6, h: 2 } }] }
    expect((await call('bob', 'PUT', `/api/v1/dashboards/${made.id}`, placed)).status).toBe(200)
    const after = (await (await call('ann', 'GET', `/api/v1/dashboards/${made.id}`)).json()) as { title: string; shared: boolean; widgets: { layout?: unknown }[] }
    expect([after.title, after.shared, after.widgets[0]?.layout]).toEqual(['changed by bob', true, { x: 6, y: 0, w: 6, h: 2 }])
    expect((await call('bob', 'DELETE', `/api/v1/dashboards/${made.id}`)).status).toBe(404)
    expect((await call('ann', 'POST', '/api/v1/dashboards', { title: 'x', widgets: [{ type: 'note', text: 'x', layout: { x: 10, y: 0, w: 4, h: 2 } }] })).status).toBe(400)
    // Not shared: not bob's to change.
    expect((await call('ann', 'PUT', `/api/v1/dashboards/${made.id}`, { ...draft, shared: false })).status).toBe(200)
    expect((await call('bob', 'PUT', `/api/v1/dashboards/${made.id}`, draft)).status).toBe(404)

    expect((await call('ann', 'POST', '/api/v1/dashboards', { title: 'x', widgets: [{ type: 'script' }] })).status).toBe(400)
    expect((await call('ann', 'POST', '/api/v1/dashboards', { title: '', widgets: [] })).status).toBe(400)
    expect((await call('ann', 'POST', '/api/v1/dashboards', { title: 'x', widgets: [{ type: 'problems', of: 'services', show: 'everything', layout: { x: 0, y: 0, w: 6, h: 4 } }] })).status).toBe(400)
    expect((await call('ann', 'POST', '/api/v1/dashboards', { title: 'x', range: '1y', widgets: [] })).status).toBe(400)
    expect((await call('ann', 'POST', '/api/v1/dashboards', { title: 'x', widgets: [{ type: 'metric', series: Array(9).fill({ backend: 'a', host: 'h', label: 'l' }), layout: { x: 0, y: 0, w: 6, h: 4 } }] })).status).toBe(400)
    // Every panel has its place.
    expect((await call('ann', 'POST', '/api/v1/dashboards', { title: 'x', widgets: [{ type: 'status' }] })).status).toBe(400)
    expect((await call('ann', 'DELETE', `/api/v1/dashboards/${made.id}`)).status).toBe(200)
  })

  it('are not changed by a read-only user unless its own, are audited, and are kept to a size', async () => {
    const store = new Store(':memory:')
    const app = buildApp({ backends: [], store, events: new Events([]), roles: new RolesConfig({ authorized_for_read_only: ['reader'] }), limiter: new Limiter(), cookieSecure: false })
    const call = (user: string, method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { Authorization: `Bearer ${store.newToken(user, 't').token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
    const draft = { title: 'Wall', shared: true, widgets: [] }
    const made = (await (await call('ann', 'POST', '/api/v1/dashboards', draft)).json()) as { id: number }
    expect((await call('reader', 'PUT', `/api/v1/dashboards/${made.id}`, { ...draft, title: 'ignore alerts' })).status).toBe(403)
    const own = (await (await call('reader', 'POST', '/api/v1/dashboards', { ...draft, title: 'Reader' })).json()) as { id: number }
    expect((await call('reader', 'PUT', `/api/v1/dashboards/${own.id}`, { ...draft, title: 'Reader 2' })).status).toBe(200)
    expect((await call('bob', 'PUT', `/api/v1/dashboards/${made.id}`, { ...draft, title: 'Wall 2' })).status).toBe(200)
    expect(store.auditTail(10).map((row) => row.action)).toEqual(expect.arrayContaining(['dashboard made', 'dashboard changed']))
    expect(store.auditTail(10).some((row) => row.detail.includes('(of ann)'))).toBe(true)
    // A dashboard may carry a drawing as draw.io wrote it: a body over 4 MB is not read; a long title is refused.
    expect((await call('ann', 'POST', '/api/v1/dashboards', JSON.stringify({ ...draft, title: 'x'.repeat(4_200_000) }))).status).toBe(413)
    expect((await call('ann', 'POST', '/api/v1/dashboards', JSON.stringify({ ...draft, title: 'x'.repeat(1_100_000) }))).status).toBe(400)
  })
})

describe('one nuthatch over the nuthatch of a site', () => {
  const KEY = 'k'.repeat(40)
  const hashOf = (key: string) => createHash('sha256').update(key).digest('hex')

  /** A site with one engine, and a central nuthatch with an engine of its own that asks the site with `key`. */
  function pair(peer: { readOnly?: boolean; config?: boolean } = {}, key = KEY) {
    const engine = (name: string, hosts: string[]) =>
      fake(name, (request) => {
        if (request.startsWith('GET contactgroups')) return [['admins', ['ann']]]
        if (request.startsWith('GET contacts')) return [[1]]
        if (request.startsWith('GET status')) return [['1.5.2', '1.5.1', 1]]
        if (request.includes('Stats:') && request.includes('AuthUser: ops')) return [[request.includes('name = web1') ? 1 : 0]]
        if (request.includes('Stats:')) return [[hosts.length]]
        // ops is a contact of web1 only.
        return hosts.filter((h) => !request.includes('AuthUser: ops') || h === 'web1').map((h) => [h, h.length])
      })
    const roles = () => new RolesConfig({ authorized_contactgroup_for_all_hosts: ['admins'], authorized_for_all_host_commands: ['ann'] })
    const siteEngine = engine('only', ['web1', 'far1'])
    const siteStore = new Store(':memory:')
    const site = buildApp({
      backends: [siteEngine],
      store: siteStore,
      events: new Events([]),
      roles: roles(),
      limiter: new Limiter(),
      cookieSecure: false,
      peers: [{ name: 'central', keyHash: hashOf(KEY), readOnly: peer.readOnly === true, config: peer.config === true }],
    })
    const toSite = ((input: string | URL | Request, init?: RequestInit) => {
      const path = String(input).replace('https://site.example.test', '')
      // The stream of events is not part of these tests.
      if (path === '/api/v1/events') return new Promise<Response>(() => undefined)
      return Promise.resolve(site.request(path, init))
    }) as typeof fetch
    const store = new Store(':memory:')
    const central = buildApp({
      backends: [engine('near', ['near1', 'web1'])],
      store,
      events: new Events([]),
      roles: roles(),
      limiter: new Limiter(),
      cookieSecure: false,
      remotes: [new RemoteSite('east', 'https://site.example.test', key, toSite)],
    })
    const post = (path: string, user: string, body: unknown) =>
      central.request(path, { method: 'POST', headers: { Authorization: `Bearer ${store.newToken(user, 't').token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { central, site, siteEngine, siteStore, store, post }
  }

  it('passes looking at a host on to the site, which decides', async () => {
    // The site looks from where its engine is; the central one only passes it on.
    const asked: string[] = []
    const { post, site } = pair({ config: true })
    const original = site.request.bind(site)
    site.request = ((input: string, init?: RequestInit) => {
      asked.push(String(input))
      return original(input, init)
    }) as typeof site.request
    const answer = await post('/api/v1/config/east/discover', 'ann', { target: 'nas.example.test' })
    expect(asked).toContain('/api/v1/config/only/discover')
    // The site decides by its own roles: ann may not change its config.
    expect(((await answer.json()) as { error: string }).error).toContain('config_edit')
    // A key that may only read gets nowhere with it.
    const readOnly = pair({ readOnly: true, config: true })
    const refused = await readOnly.post('/api/v1/config/east/discover', 'ann', { target: 'nas.example.test' })
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(((await refused.json()) as { error: string }).error).toMatch(/may not change the config|may only read/)
  })

  it('shows both, sorted as one, each under its name', async () => {
    const { post } = pair()
    const answer = (await (await post('/api/v1/query', 'ann', { table: 'hosts', columns: ['name', 'state'], sort: [{ column: 'name' }], offset: 1, limit: 2 })).json()) as QueryAnswer
    expect(answer.rows).toEqual([
      { name: 'near1', state: 5, backend: 'near' },
      { name: 'web1', state: 4, backend: 'east' },
    ])
    expect(answer.total).toBe(4)
    const stats = (await (await post('/api/v1/stats', 'ann', { table: 'hosts', headers: ['Stats: state >= 0'] })).json()) as { groups: { values: number[] }[]; by_backend: Record<string, unknown> }
    expect(stats.groups[0]?.values).toEqual([4])
    expect(Object.keys(stats.by_backend).sort()).toEqual(['east', 'near'])
  })

  it('leaves it to the site what a user may see and do there', async () => {
    const { post, siteEngine, siteStore, store } = pair()
    const ops = (await (await post('/api/v1/query', 'ops', { table: 'hosts', columns: ['name', 'state'], backends: ['east'] })).json()) as QueryAnswer
    expect(ops.rows.map((r) => r.name)).toEqual(['web1'])
    const comment = (host: string) => ({ backend: 'east', command: 'ADD_HOST_COMMENT', args: [host, '1', 'x', 'hello'] })
    expect((await post('/api/v1/command', 'ops', comment('web1'))).status).toBe(200)
    expect((await post('/api/v1/command', 'ops', comment('far1'))).status).toBe(403)
    expect(siteEngine.sent.map((line) => line.replace(/^\[\d+\] /, ''))).toEqual(['ADD_HOST_COMMENT;web1;1;ops;hello'])
    expect(siteStore.auditTail(5).find((row) => row.action === 'command')?.detail).toContain('(through central)')
    expect(store.auditTail(5).map((row) => row.action).sort()).toEqual(['command passed on', 'command refused'])
  })

  it('is kept to reading by a key that may only read, and out by a wrong one', async () => {
    const readOnly = pair({ readOnly: true })
    expect((await readOnly.post('/api/v1/query', 'ann', { table: 'hosts', columns: ['name'], backends: ['east'] })).status).toBe(200)
    expect((await readOnly.post('/api/v1/command', 'ann', { backend: 'east', command: 'ADD_HOST_COMMENT', args: ['web1', '1', 'x', 'y'] })).status).toBe(403)
    expect(readOnly.siteEngine.sent).toEqual([])

    const wrong = pair({}, 'w'.repeat(40))
    const answer = (await (await wrong.post('/api/v1/query', 'ann', { table: 'hosts', columns: ['name'] })).json()) as QueryAnswer
    expect(answer.rows.map((r) => r.backend)).toEqual(['near', 'near'])
    expect(answer.errors.east).toBe("the site does not take this nuthatch's key")
    // What is only this nuthatch's is not for another one.
    const direct = (path: string) => wrong.site.request(path, { headers: { Authorization: `Peer ${KEY}`, 'X-Nuthatch-User': 'ann' } })
    expect((await direct('/api/v1/session')).status).toBe(200)
    expect((await direct('/api/v1/dashboards')).status).toBe(403)
    expect((await direct('/api/v1/audit')).status).toBe(403)
    expect((await wrong.site.request('/api/v1/session', { headers: { Authorization: `Peer ${KEY}`, 'X-Nuthatch-User': 'a%0Ab' } })).status).toBe(401)
  })
})

describe('an app served from elsewhere', () => {
  it('takes what changes something as JSON only, so that a page of another site cannot send it', async () => {
    const backend = fake('site', () => [[1]])
    const app = buildApp({ backends: [backend], store: new Store(':memory:'), events: new Events([]), roles: new RolesConfig({ authorized_for_all_host_commands: ['admin'] }), limiter: new Limiter(), cookieSecure: false, devUser: 'admin' })
    const body = JSON.stringify({ backend: 'site', command: 'DISABLE_HOST_NOTIFICATIONS', args: ['web1'] })
    // As a form or a no-cors fetch of another site's page would send it.
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
      const answer = await app.request('/api/v1/command', { method: 'POST', headers: { 'Content-Length': String(body.length), ...(type ? { 'Content-Type': type } : {}) }, body })
      expect(answer.status, String(type)).toBe(415)
    }
    expect(backend.sent).toEqual([])
    expect((await app.request('/api/v1/command', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length) }, body })).status).toBe(200)
    expect(backend.sent).toHaveLength(1)
  })

  it('counts failed logins by the client behind a proxy, not by the proxy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuthatch-proxy-'))
    writeFileSync(join(dir, 'htpasswd'), `ann:${bcrypt.hashSync('s3cret', 4)}\nbob:${bcrypt.hashSync('hunter22', 4)}\n`)
    const app = buildApp({ backends: [], store: new Store(':memory:'), events: new Events([]), roles: new RolesConfig(), limiter: new Limiter(), htpasswd: new Htpasswd(join(dir, 'htpasswd')), cookieSecure: true })
    const login = (user: string, password: string, forwarded?: string) =>
      app.request('/api/v1/login', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(forwarded ? { 'X-Forwarded-For': forwarded } : {}) }, body: JSON.stringify({ user, password }) })
    // Someone guesses at five names from one address; the first hop is theirs to write, the last is the proxy's.
    for (const name of ['a1', 'a2', 'a3', 'a4', 'a5']) expect((await login(name, 'wrong', '198.51.100.7, 203.0.113.9')).status).toBe(401)
    expect((await login('a6', 'wrong', '192.0.2.99, 203.0.113.9')).status).toBe(429)
    // Everyone else still logs in, from another address and with no address at all.
    expect((await login('ann', 's3cret', '203.0.113.50')).status).toBe(200)
    expect((await login('bob', 'hunter22')).status).toBe(200)
    // Without an address, failures count against the user tried, and nobody else.
    for (let n = 0; n < 5; n++) expect((await login('ann', 'wrong')).status).toBe(401)
    expect((await login('ann', 's3cret')).status).toBe(429)
    expect((await login('bob', 'hunter22')).status).toBe(200)
    rmSync(dir, { recursive: true })
  })

  it('may call with a token when its origin is listed, and logs in for one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuthatch-app-'))
    writeFileSync(join(dir, 'htpasswd'), `ann:${bcrypt.hashSync('s3cret', 4)}\n`)
    const store = new Store(':memory:')
    const app = buildApp({
      backends: [],
      store,
      events: new Events([]),
      roles: new RolesConfig(),
      limiter: new Limiter(),
      htpasswd: new Htpasswd(join(dir, 'htpasswd')),
      cookieSecure: false,
      appOrigins: ['capacitor://localhost'],
    })
    const preflight = (origin: string) => app.request('/api/v1/query', { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } })
    expect((await preflight('capacitor://localhost')).headers.get('Access-Control-Allow-Origin')).toBe('capacitor://localhost')
    expect((await preflight('capacitor://localhost')).headers.get('Access-Control-Allow-Headers')).toContain('Authorization')
    expect((await preflight('https://elsewhere.example.test')).status).toBe(403)

    const login = await app.request('/api/v1/login', {
      method: 'POST',
      headers: { Origin: 'capacitor://localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: 'ann', password: 's3cret', token: 'my phone' }),
    })
    expect(login.headers.get('Set-Cookie')).toBeNull()
    expect(login.headers.get('Access-Control-Allow-Origin')).toBe('capacitor://localhost')
    const { token, id } = (await login.json()) as { token: string; id: number }
    expect(store.tokens('ann')).toMatchObject([{ id, name: 'my phone' }])
    const session = await app.request('/api/v1/session', { headers: { Authorization: `Bearer ${token}`, Origin: 'capacitor://localhost' } })
    expect(session.status).toBe(200)
    // Logging out of the app deletes its token.
    expect((await app.request(`/api/v1/tokens/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } })).status).toBe(200)
    expect((await app.request('/api/v1/session', { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401)
    // An origin that is not listed gets an answer its browser will not hand to the page.
    const other = await app.request('/api/v1/session', { headers: { Origin: 'https://elsewhere.example.test' } })
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull()
    rmSync(dir, { recursive: true })
  })
})

describe('looking at a host before adding it', () => {
  it('takes a name, an address or a URL, and nothing else', () => {
    expect(parseTarget('nas.example.test')).toEqual({ host: 'nas.example.test' })
    expect(parseTarget(' 192.0.2.7 ')).toEqual({ host: '192.0.2.7' })
    expect(parseTarget('https://photos.example.test/api/ping')).toEqual({ host: 'photos.example.test', url: { https: true, port: 443, path: '/api/ping' } })
    expect(parseTarget('http://192.0.2.7:8096/')).toEqual({ host: '192.0.2.7', url: { https: false, port: 8096, path: '/' } })
    for (const bad of ['', 'two words', 'nas;rm', 'ftp://x.test/', 'https://u:p@x.test/', 'https://x.test/a!b', 'https://x.test/$USER1$', 42]) {
      expect(() => parseTarget(bad)).toThrow()
    }
    expect(hostName('nas.example.test')).toBe('nas')
    expect(hostName('192.0.2.7')).toBe('192.0.2.7')
  })

  it('suggests checks for what answered, ticking what is worth watching', () => {
    const found: FoundPort[] = [
      { port: 22, service: 'SSH', kind: 'banner', banner: 'SSH-2.0-OpenSSH_9.8' },
      { port: 23, service: 'Telnet', kind: 'open' },
      { port: 80, service: 'HTTP', kind: 'web', http: { status: 301, location: 'https://nas.example.test/' } },
      { port: 443, service: 'HTTPS', kind: 'web', http: { status: 200, title: 'NAS' }, tls: { expires: '2027-01-01T00:00:00Z', days: 61, trusted: true } },
      { port: 8443, service: 'Web 8443', kind: 'web', http: { status: 200 }, tls: { expires: '2027-01-01T00:00:00Z', days: 400, trusted: false, issuer: 'self' } },
      { port: 5432, service: 'PostgreSQL', kind: 'open' },
      { port: 3000, service: 'Web 3000', kind: 'web', http: { status: 200, title: 'Grafana: the dashboards' } },
    ]
    const { host_check, suggestions } = suggest({ host: 'nas.example.test' }, found, true)
    expect(host_check).toBeUndefined()
    const table = suggestions.map((s) => [s.description, s.check_command, s.checked])
    expect(table).toEqual([
      ['SSH', 'nuthatch_ssh!22', true],
      ['Telnet', 'nuthatch_tcp!23', false],
      ['HTTP', 'nuthatch_http!80!/', false],
      ['HTTPS', 'nuthatch_https!443!/', true],
      ['Certificate', 'nuthatch_cert!443', true],
      ['Web 8443', 'nuthatch_https!8443!/', true],
      ['Certificate 8443', 'nuthatch_cert!8443', false],
      ['PostgreSQL', 'nuthatch_tcp!5432', true],
      ['Grafana', 'nuthatch_http!3000!/', true],
    ])
    // Every suggestion uses one of nuthatch's own commands, as a description may be.
    for (const s of suggestions) expect(CATALOGUE_NAMES).toContain(s.check_command.split('!')[0])
    // A host that does not answer ping is checked on its first open port.
    expect(suggest({ host: 'nas.example.test' }, found, false).host_check).toBe('nuthatch_tcp!22')
    // A URL: a check of exactly that, and of its certificate.
    const url = suggest(parseTarget('https://photos.example.test/api/ping'), [], true).suggestions
    expect(url.map((s) => s.check_command)).toEqual(['nuthatch_https!443!/api/ping', 'nuthatch_cert!443'])
    expect(url[0]?.description).toBe('HTTPS /api/ping')
  })

  it('finds a web server and its page title', async () => {
    const server = createServer((_, response) => response.end('<html><title>Hello there</title></html>'))
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as AddressInfo
    try {
      const seen = await discover(`http://127.0.0.1:${port}/`)
      expect(seen.address).toBe('127.0.0.1')
      expect(seen.found.find((f) => f.port === port)?.http).toMatchObject({ status: 200, title: 'Hello there' })
      expect(seen.suggestions[0]).toMatchObject({ check_command: `nuthatch_http!${port}!/`, checked: true })
    } finally {
      server.close()
    }
  }, 20_000)

  it("lists the tailnet's machines, one's own and those online first", () => {
    const status = {
      Self: { DNSName: 'me.tail.example.test.' },
      Peer: {
        a: { DNSName: 'nas.tail.example.test.', OS: 'linux', Online: true },
        b: { DNSName: 'Old-Laptop.tail.example.test.', OS: 'windows', Online: false },
        c: { DNSName: 'friend.other.example.test.', OS: '', Online: true, ShareeNode: true },
        d: { DNSName: '', OS: 'linux', Online: true },
        e: { DNSName: 'bad name;x.example.test.', Online: true },
      },
    }
    expect(tailnetMachines(status)).toEqual([
      { name: 'nas', address: 'nas.tail.example.test', os: 'linux', online: true, shared: false },
      { name: 'old-laptop', address: 'old-laptop.tail.example.test', os: 'windows', online: false, shared: false },
      { name: 'friend', address: 'friend.other.example.test', os: '', online: true, shared: true },
    ])
    expect(tailnetMachines(null)).toEqual([])
  })

  it("brings its own commands, written from nuthatch's list only", () => {
    const text = catalogueFile('/usr/lib/monitoring-plugins')
    const defined = parseObjects(text)
    expect(defined.map((d) => d.attrs[0]?.[1])).toEqual(CATALOGUE_NAMES)
    expect(text).toContain('/usr/lib/monitoring-plugins/check_ssh -H $HOSTADDRESS$ -p $ARG1$')
    // checkd's own commands are not written for Naemon, nor offered there.
    const forNaemon = parseObjects(catalogueFile('/usr/lib/monitoring-plugins', false)).map((d) => d.attrs[0]?.[1])
    expect(forNaemon).not.toContain('nuthatch_aggregate')
    expect(forNaemon).not.toContain('nuthatch_passive')
    expect(forNaemon).toContain('nuthatch_ssh')
    expect(pluginsDir(undefined)).toBe('$USER1$')
    for (const bad of ['relative/path', '/x;y', '$USER1$/x', '/usr/lib/plugins/']) expect(() => pluginsDir(bad)).toThrow()
    // No host may take the file's name.
    const choices = { commands: ['nuthatch_ssh'], contacts: [], contactgroups: [], hostgroups: [], servicegroups: [] }
    expect(() => checkHost({ name: 'nuthatch-commands', address: 'x.test', use: 'generic-host' }, choices, { host: ['generic-host'], service: [] })).toThrow(/nuthatch's own file/)
  })
})

describe('notifications pushed to browsers', () => {
  /** A browser's side of a subscription, and how it opens a message. */
  function browser(endpoint = 'https://fcm.googleapis.com/fcm/send/abc') {
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    const auth = randomBytes(16)
    const subscription = { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } }
    const open = (body: Buffer): string => {
      const salt = body.subarray(0, 16)
      const idLength = body.readUInt8(20)
      const theirs = body.subarray(21, 21 + idLength)
      const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(theirs), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), theirs]), 32))
      const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
      const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
      const sealed = body.subarray(21 + idLength)
      const decipher = createDecipheriv('aes-128-gcm', key, nonce)
      decipher.setAuthTag(sealed.subarray(sealed.length - 16))
      const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()])
      expect(plain[plain.length - 1]).toBe(2)
      return plain.subarray(0, plain.length - 1).toString()
    }
    return { subscription, open }
  }

  it('encrypts so that only the browser reads it, and signs as this server', () => {
    const { subscription, open } = browser()
    const checked = checkSubscription(subscription)
    const body = encrypt(checked, 'web1 is DOWN — ünïcode')
    expect(body.readUInt32BE(16)).toBe(4096)
    expect(open(body)).toBe('web1 is DOWN — ünïcode')
    expect(body.includes(Buffer.from('web1'))).toBe(false)

    const keys = newServerKeys()
    expect(Buffer.from(keys.publicKey, 'base64url')).toHaveLength(65)
    const header = vapid(checked.endpoint, keys, 'mailto:ops@example.test', 1_700_000_000_000)
    const [, token = '', key = ''] = header.match(/^vapid t=([^,]+), k=(.+)$/) ?? []
    expect(key).toBe(keys.publicKey)
    const [head = '', claims = '', signature = ''] = token.split('.')
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: 1_700_000_000 + 12 * 3600, sub: 'mailto:ops@example.test' })
    expect(cryptoVerify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKeyOf(keys), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true)
  })

  it('sends only to the push services of browsers', () => {
    const { subscription } = browser()
    for (const endpoint of ['https://web.push.apple.com/abc', 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://db5p.notify.windows.com/w/?token=abc']) {
      expect(checkSubscription({ ...subscription, endpoint }).endpoint).toBe(endpoint)
    }
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.example.test/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com:8443/x', 'https://u@fcm.googleapis.com/x', 'nonsense']) {
      expect(() => checkSubscription({ ...subscription, endpoint })).toThrow()
    }
    expect(() => checkSubscription({ endpoint: subscription.endpoint, keys: { p256dh: 'short', auth: subscription.keys.auth } })).toThrow(/keys/)
  })

  it('tell several notices that came together as one message', () => {
    const notice = (host: string, service: string, state: string) => ({ contact: 'ann', host, service, state, output: 'x' })
    const digest = digestOf('site a', [notice('sw1', '', 'DOWN'), notice('web1', 'http', 'CRITICAL'), notice('web2', '', 'UP')])
    expect(digest).toEqual({
      title: 'site a: 2 problems, 1 recovery',
      body: 'sw1 is DOWN\nweb1 / http is CRITICAL\nweb2 is UP',
      url: 'problems',
      tag: 'site a/digest',
    })
    const many = digestOf('s', Array.from({ length: 9 }, (_, n) => notice(`h${n}`, '', 'DOWN')))
    expect(many.title).toBe('s: 9 problems')
    expect(many.body.split('\n')).toHaveLength(7)
    expect(many.body.endsWith('and 3 more')).toBe(true)
  })

  it('reads the notifications of a log, and nothing else', () => {
    expect(parseNotice('SERVICE NOTIFICATION: ann;web1;http;CRITICAL;notify-by-mail;Connection refused; really')).toEqual({ contact: 'ann', host: 'web1', service: 'http', state: 'CRITICAL', output: 'Connection refused' })
    expect(parseNotice('HOST NOTIFICATION: ann;web1;DOWN;notify-host;PING CRITICAL')).toEqual({ contact: 'ann', host: 'web1', service: '', state: 'DOWN', output: 'PING CRITICAL' })
    expect(parseNotice('SERVICE NOTIFICATION: ann;web1;http;ACKNOWLEDGEMENT (CRITICAL);n;out;bob;on it')?.state).toBe('ACKNOWLEDGEMENT (CRITICAL)')
    // As the engines give it: the time of the log file in front.
    expect(parseNotice('[1794584351] HOST NOTIFICATION: ann;web1;DOWN;notify-host;PING CRITICAL')).toEqual({ contact: 'ann', host: 'web1', service: '', state: 'DOWN', output: 'PING CRITICAL' })
    expect(parseNotice('[1794584351] SERVICE ALERT: web1;http;CRITICAL;HARD;3;x')).toBeNull()
    expect(parseNotice('SERVICE ALERT: web1;http;CRITICAL;HARD;3;x')).toBeNull()
    expect(parseNotice('HOST NOTIFICATION: ;web1;DOWN;n;x')).toBeNull()
    expect(messageOf('site a', { contact: 'ann', host: 'web1', service: 'disk /', state: 'WARNING', output: 'x' })).toEqual({
      title: 'web1 / disk / is WARNING',
      body: 'x',
      url: 'service/site%20a/web1/disk%20%2F',
      tag: 'site a/web1/disk /',
    })
  })

  it('passes on what the engine told a contact, once, to that user alone', async () => {
    const ann = browser('https://fcm.googleapis.com/fcm/send/ann')
    const bob = browser('https://fcm.googleapis.com/fcm/send/bob')
    const gone = browser('https://fcm.googleapis.com/fcm/send/gone')
    const store = new Store(':memory:')
    store.addPush('ann', checkSubscription(ann.subscription), 'phone')
    store.addPush('ann', checkSubscription(gone.subscription), 'old phone')
    store.addPush('bob', checkSubscription(bob.subscription), 'laptop')
    const got: { to: string; text: string; urgency: string | null }[] = []
    const service = (async (input: string | URL | Request, init?: RequestInit) => {
      const to = String(input).split('/').pop() ?? ''
      if (to === 'gone') return new Response('', { status: 410 })
      const open = to === 'ann' ? ann.open : bob.open
      got.push({ to, text: open(Buffer.from(init?.body as Uint8Array)), urgency: new Headers(init?.headers).get('Urgency') })
      return new Response('', { status: 201 })
    }) as typeof fetch
    let log: [number, string][] = [
      [100, '[100] SERVICE NOTIFICATION: ann;web1;http;CRITICAL;notify-desktop;refused'],
      [100, '[100] SERVICE NOTIFICATION: ann;web1;http;CRITICAL;notify-mail;refused'],
      [100, '[100] HOST NOTIFICATION: nobody;web1;DOWN;n;x'],
    ]
    const backend = fake('site', (request) => (request.startsWith('GET log') ? log : []))
    const pusher = new Pusher(store, 'mailto:ops@example.test', [backend], 0, service)
    // The keys are kept, so browsers stay subscribed over a restart.
    expect(new Pusher(store, 'mailto:ops@example.test', [], 0, service).keys).toEqual(pusher.keys)

    const seen = new Set<string>()
    let since = await pusher.pass(backend, 90, seen, 101)
    await new Promise((done) => setTimeout(done, 50))
    expect(since).toBe(100)
    expect(backend.asked.at(-1)).toContain('Filter: time >= 90')
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject({ to: 'ann', urgency: 'high' })
    expect(JSON.parse(got[0]?.text ?? '{}')).toEqual({ title: 'web1 / http is CRITICAL', body: 'refused', url: 'service/site/web1/http', tag: 'site/web1/http' })
    // The browser that is gone is forgotten.
    expect(store.pushOf('ann').map((row) => row.name)).toEqual(['phone'])

    // Asked again, the same second comes back and is not sent twice; what is new is.
    log = [...log, [103, 'SERVICE NOTIFICATION: bob;web1;http;OK;n;fine again']]
    since = await pusher.pass(backend, since, seen, 104)
    await new Promise((done) => setTimeout(done, 50))
    expect(since).toBe(103)
    expect(got.map((g) => [g.to, g.urgency])).toEqual([['ann', 'high'], ['bob', 'normal']])
    expect(seen.size).toBe(1)
    // Nothing notified for a long while: the window moves on all the same,
    // to a minute back, and nothing is sent twice.
    since = await pusher.pass(backend, since, seen, 1000)
    expect(since).toBe(940)
    expect(seen.size).toBe(0)
    since = await pusher.pass(backend, since, seen, 1010)
    expect(backend.asked.at(-1)).toContain('Filter: time >= 940')
    await new Promise((done) => setTimeout(done, 50))
    expect(got).toHaveLength(2)
  })

  it('lets a user subscribe a browser, and take it out', async () => {
    const store = new Store(':memory:')
    const sent: string[] = []
    const pusher = new Pusher(store, 'mailto:ops@example.test', [], 0, (async (input: string | URL | Request) => {
      sent.push(String(input))
      return new Response('', { status: 201 })
    }) as typeof fetch)
    const make = (withPusher: boolean) =>
      buildApp({ backends: [], store, events: new Events([]), roles: new RolesConfig({}), limiter: new Limiter(), cookieSecure: false, pusher: withPusher ? pusher : undefined })
    const headers = { Authorization: `Bearer ${store.newToken('ann', 't').token}`, 'Content-Type': 'application/json' }
    const call = (app: ReturnType<typeof make>, method: string, path: string, body?: unknown) => app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const { subscription } = browser()

    expect(await (await call(make(false), 'GET', '/api/v1/notifications')).json()).toEqual({ enabled: false, devices: [] })
    expect((await call(make(false), 'POST', '/api/v1/notifications', { subscription })).status).toBe(400)

    const app = make(true)
    expect((await call(app, 'POST', '/api/v1/notifications', { subscription: { ...subscription, endpoint: 'https://evil.example.test/x' } })).status).toBe(400)
    expect((await call(app, 'POST', '/api/v1/notifications', { subscription, name: 'my phone' })).status).toBe(200)
    const state = (await (await call(app, 'GET', '/api/v1/notifications')).json()) as { enabled: boolean; key: string; devices: { name: string; endpoint: string }[] }
    expect(state).toMatchObject({ enabled: true, key: pusher.keys.publicKey, devices: [{ name: 'my phone', endpoint: subscription.endpoint }] })
    expect(await (await call(app, 'POST', '/api/v1/notifications/test')).json()).toEqual({ sent: 1, gone: 0, failed: 0 })
    expect(sent).toEqual([subscription.endpoint])
    expect((await call(app, 'POST', '/api/v1/notifications/remove', { endpoint: subscription.endpoint })).status).toBe(200)
    expect(store.pushOf('ann')).toHaveLength(0)
  })
})

describe('a short history for graphs', () => {
  it('keeps the numbers of checks, once each, and gives them back by label', async () => {
    let rows: unknown[][] = [
      ['web1', 'http', 1000, 'time=0.25s;1;2;0 size=512B'],
      ['web1', 'disk', 1000, "'/ used'=41%;80;90;0;100"],
    ]
    const backend = fake('site', (request) => (request.startsWith('GET services') ? rows : request.startsWith('GET hosts') ? [['web1', 990, 'rta=1.5ms pl=0%']] : []))
    const graphs = new Graphs(':memory:', 7, [backend], 0)
    expect(await graphs.sample(backend, 900)).toBe(1000)
    expect(backend.asked.at(-1)).toContain('Filter: last_check >= 780')
    // Asked again with an overlap: nothing is kept twice.
    rows = [...rows, ['web1', 'http', 1060, 'time=0.75s;1;2;0 size=512B']]
    expect(await graphs.sample(backend, 900)).toBe(1060)
    expect(graphs.series('site', 'web1', 'http', 24, 1100)).toEqual([
      { label: 'time', unit: 's', points: [[1000, 0.25], [1060, 0.75]] },
      { label: 'size', unit: 'B', points: [[1000, 512], [1060, 512]] },
    ])
    expect(graphs.series('site', 'web1', 'disk', 24, 1100)).toEqual([{ label: '/ used', unit: '%', points: [[1000, 41]] }])
    expect(graphs.series('site', 'web1', '', 24, 1100).map((s) => s.label)).toEqual(['rta', 'pl'])
    expect(graphs.series('other', 'web1', 'http', 24, 1100)).toEqual([])
    // A check of the same second as the newest seen, and one that started
    // before it and ended after the last look, are not lost.
    rows = [...rows, ['web1', 'late', 1060, 'x=1'], ['web1', 'slow', 1030, 'x=2']]
    expect(await graphs.sample(backend, 1060)).toBe(1060)
    expect(graphs.series('site', 'web1', 'late', 24, 1100)[0]?.points).toEqual([[1060, 1]])
    expect(graphs.series('site', 'web1', 'slow', 24, 1100)[0]?.points).toEqual([[1030, 2]])
    // Only the hours asked for; and what is older than the days kept goes.
    expect(graphs.series('site', 'web1', 'http', 1, 1000 + 3600 + 30)[0]?.points).toEqual([[1060, 0.75]])
    // Or from one moment to another.
    expect(graphs.series('site', 'web1', 'http', { from: 990, to: 1010 })[0]?.points.map((p) => p[0])).toEqual([1000])
    graphs.prune(1030 + 7 * 86400)
    expect(graphs.series('site', 'web1', 'http', 24 * 31, 1100 + 7 * 86400)[0]?.points).toEqual([[1060, 0.75]])
    expect(graphs.series('site', 'web1', 'disk', 24 * 31, 1100 + 7 * 86400)).toEqual([])
  })

  it('averages when there are more points than a graph shows', () => {
    const many: [number, number][] = Array.from({ length: 1000 }, (_, n) => [n * 60, n % 2])
    const thinned = thin(many, 100)
    expect(thinned.length).toBeLessThanOrEqual(100)
    expect(thinned.length).toBeGreaterThan(90)
    for (const [, value] of thinned) expect(value).toBeCloseTo(0.5, 1)
    expect(thin([[1, 2], [3, 4]], 100)).toEqual([[1, 2], [3, 4]])
  })

  it('shows a graph only to those who see the host or service', async () => {
    const backend = fake('site', (request) => {
      if (request.startsWith('GET contactgroups')) return [['admins', ['ann']]]
      if (request.startsWith('GET contacts')) return [[1]]
      if (request.includes('AuthUser: ops') && request.includes('Stats:')) return [[request.includes('name = web1') ? 1 : 0]]
      return []
    })
    const store = new Store(':memory:')
    const graphs = new Graphs(':memory:', 7, [backend], 0)
    const at = Math.floor(Date.now() / 1000) - 60
    graphs.record('site', 'web1', '', at, 'rta=1.5ms')
    graphs.record('site', 'db1', '', at, 'rta=2.5ms')
    const make = (withGraphs: boolean) =>
      buildApp({ backends: [backend], store, events: new Events([]), roles: new RolesConfig({ authorized_contactgroup_for_all_hosts: ['admins'] }), limiter: new Limiter(), cookieSecure: false, graphs: withGraphs ? graphs : undefined })
    const get = (app: ReturnType<typeof make>, user: string, host: string) =>
      app.request(`/api/v1/graph?backend=site&host=${host}`, { headers: { Authorization: `Bearer ${store.newToken(user, 't').token}` } })
    const app = make(true)
    expect(await (await get(app, 'ann', 'db1')).json()).toEqual({ enabled: true, series: [{ label: 'rta', unit: 'ms', points: [[at, 2.5]] }] })
    expect((await get(app, 'ops', 'web1')).status).toBe(200)
    expect((await get(app, 'ops', 'db1')).status).toBe(403)
    expect(await (await get(make(false), 'ann', 'db1')).json()).toEqual({ enabled: false, series: [] })
  })
})

describe('events', () => {
  /** A backend whose one sum is `state.n`, and whose waits end when `wake` is called. */
  function waiting(supported = true) {
    const state = { n: 0 }
    const waits: string[] = []
    let wake: (() => void) | undefined
    const backend: Backend = {
      ...fake('site', () => [[state.n]]),
      wait: (trigger, ms) => {
        waits.push(trigger)
        if (!supported) return Promise.resolve('unsupported')
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve('quiet'), ms)
          wake = () => {
            clearTimeout(timer)
            resolve('woken')
          }
        })
      },
    }
    return { backend, state, waits, wake: () => wake?.() }
  }
  const until = async (met: () => boolean) => {
    for (let n = 0; n < 200 && !met(); n++) await new Promise((r) => setTimeout(r, 10))
    expect(met()).toBe(true)
  }

  it('tell of a change as soon as the engine says there is one', async () => {
    const { backend, state, waits, wake } = waiting()
    // Asked every minute: only a wake can bring the news in time.
    const events = new Events([backend], 60_000)
    const got: string[] = []
    const stop = events.listen((event) => got.push(event))
    // The first round only learns what the backend looks like.
    await until(() => waits.length === 1)
    wake()
    await until(() => waits.length === 2)
    state.n = 1
    wake()
    await until(() => got.length === 1)
    expect(got).toEqual(['changed'])
    expect(waits.every((w) => w === 'state')).toBe(true)
    stop()
  })

  it('tell of a result that changes nothing, after a check was asked for', async () => {
    const { backend, waits, wake } = waiting()
    const events = new Events([backend], 60_000)
    const got: string[] = []
    const stop = events.listen((event) => got.push(event))
    await until(() => waits.length === 1)
    events.expectCheck('site')
    wake()
    await until(() => waits.length === 2)
    expect(got).toEqual([])
    expect(waits[1]).toBe('check')
    wake()
    await until(() => got.length === 1)
    stop()
  })

  it('ask at their pace an engine that does not wait', async () => {
    const { backend, state, waits } = waiting(false)
    const events = new Events([backend], 30)
    const got: string[] = []
    const stop = events.listen((event) => got.push(event))
    await until(() => waits.length >= 2)
    state.n = 1
    await until(() => got.length === 1)
    // Not in a loop as fast as it can go.
    expect(waits.length).toBeLessThan(40)
    stop()
  })
})

describe('a downtime for many', () => {
  function site(roles: Record<string, string[]>, visible = ['web1', 'web2']) {
    const backend = fake('site', (request) => {
      if (request.startsWith('GET contactgroups')) return [['admins', ['ann']]]
      if (request.startsWith('GET contacts')) return [[1]]
      if (request.startsWith('GET hosts\nAuthUser')) return [[0]]
      if (request.startsWith('GET hosts\nStats')) return [[3]]
      if (request.startsWith('GET hosts\nColumns: name')) return (request.includes('AuthUser: ops') ? visible : ['web1', 'web2', 'web3']).map((name) => [name])
      if (request.startsWith('GET services\nColumns: host_name description')) return [['web1', 'backup'], ['web2', 'backup']]
      return []
    })
    const store = new Store(':memory:')
    const app = buildApp({ backends: [backend], store, events: new Events([]), roles: new RolesConfig(roles), limiter: new Limiter(), cookieSecure: false, devUser: 'ops' })
    const post = (body: unknown) => app.request('/api/v1/downtime-many', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }, body: JSON.stringify(body) })
    return { backend, store, post }
  }
  const soon = Math.floor(Date.now() / 1000) + 60
  const asked = { backend: 'site', hosts: 'web*', services: '', start: soon, end: soon + 3600, comment: 'switch work' }

  it('says what fits, and then gives each a downtime', async () => {
    const { backend, post } = site({ authorized_for_all_host_commands: ['ops'] })
    const dry = await post({ ...asked, dry_run: true })
    expect(dry.status).toBe(200)
    expect(await dry.json()).toEqual({ matches: [['web1'], ['web2'], ['web3']] })
    expect(backend.sent).toEqual([])
    // The pattern is the whole name, and nothing of it is the engine's to read as more.
    expect(backend.asked.find((r) => r.startsWith('GET hosts\nColumns: name'))).toContain('Filter: name ~ ^web.*$')
    expect((await post(asked)).status).toBe(200)
    expect(backend.sent).toHaveLength(3)
    expect(backend.sent[0]).toMatch(new RegExp(`SCHEDULE_HOST_DOWNTIME;web1;${soon};${soon + 3600};1;0;0;ops;switch work$`))
    const services = await post({ ...asked, hosts: '@webs', services: 'back?p', dry_run: true })
    expect(await services.json()).toEqual({ matches: [['web1', 'backup'], ['web2', 'backup']] })
    expect(backend.asked.at(-1)).toContain('Filter: host_groups >= webs\nFilter: description ~ ^back.p$')
  })

  it('says in the audit log how far it got when the engine stops taking them', async () => {
    const { backend, store, post } = site({ authorized_for_all_host_commands: ['ops'] })
    const send = backend.command.bind(backend)
    backend.command = async (line: string) => {
      if (backend.sent.length === 2) throw new Error('the engine went away')
      return send(line)
    }
    expect((await post(asked)).status).toBe(500)
    expect(backend.sent).toHaveLength(2)
    const last = store.auditTail(10)[0]
    expect(last).toMatchObject({ user: 'ops', action: 'command failed' })
    expect(last?.detail).toMatch(/^downtime for 2 of 3 that fit web\*, .*: switch work; then the engine went away$/)
  })

  it('covers only what a contact sees, and refuses what cannot be', async () => {
    const { backend, post } = site({})
    const answer = await post({ ...asked, dry_run: true })
    expect(await answer.json()).toEqual({ matches: [['web1'], ['web2']] })
    expect(backend.asked.at(-1)).toContain('AuthUser: ops')
    for (const bad of [{ hosts: 'web*\nGET contacts' }, { hosts: '' }, { hosts: 'a;b' }, { end: soon - 10 }, { end: 5 }]) {
      expect((await post({ ...asked, ...bad })).status, JSON.stringify(bad)).toBe(400)
    }
    const readOnly = site({ authorized_for_read_only: ['ops'] })
    expect((await readOnly.post(asked)).status).toBe(403)
    expect(readOnly.backend.sent).toEqual([])
  })
})

describe('how a service takes passive results', () => {
  it('is shown to those who see the config, with the address where it is known', async () => {
    const backend = fake('site', (request) => {
      if (request.startsWith('GET contactgroups')) return []
      if (request.startsWith('GET services\nColumns: custom_variable_names')) {
        return request.includes('description = backup') ? [[['OWNER', 'CHECKD_PASSIVE_TOKEN'], ['ann', 'abcdefghijklmnop'], 1700000000]] : [[[], [], 0]]
      }
      return []
    })
    const app = (roles: Record<string, string[]>, httpUrls?: Map<string, string>) =>
      buildApp({ backends: [backend], store: new Store(':memory:'), events: new Events([]), roles: new RolesConfig(roles), limiter: new Limiter(), cookieSecure: false, devUser: 'ops', httpUrls })
    const path = '/api/v1/passive-info/site?host=nas&service=backup'
    expect((await app({}).request(path)).status).toBe(403)
    const known = await app({ authorized_for_configuration_information: ['ops'] }, new Map([['site', 'https://checkd.example.test/']])).request(path)
    expect(await known.json()).toEqual({ takes: true, path: '/api/v1/passive/abcdefghijklmnop', url: 'https://checkd.example.test/api/v1/passive/abcdefghijklmnop', last: 1700000000 })
    const plain = app({ authorized_for_config_edit: ['ops'] })
    expect(await (await plain.request(path)).json()).toEqual({ takes: true, path: '/api/v1/passive/abcdefghijklmnop', last: 1700000000 })
    expect(await (await plain.request('/api/v1/passive-info/site?host=nas&service=disk')).json()).toEqual({ takes: false })
  })
})

describe('agents', () => {
  const urlOf = (command: string) => /'(https?:\/\/[^']+)'/.exec(command)?.[1] ?? ''
  function site(roles: Record<string, string[]>, agentBase: string | undefined = 'https://nuthatch.example.test', agentListen?: Parameters<typeof buildApp>[0]['agentListen'], engine = 'engine.example.test:4730', agentUpdate = false, extra: Partial<Parameters<typeof buildApp>[0]> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'nuthatch-agents-'))
    mkdirSync(join(dir, 'agents'))
    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dir, 'ca.crt'), '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n')
    writeFileSync(join(dir, 'bin', 'checkd-agent-linux-x86_64'), 'ELF')
    writeFileSync(join(dir, 'bin', 'notes.txt'), 'not served')
    const sum = createHash('sha256').update('ELF').digest('hex')
    writeFileSync(join(dir, 'bin', 'SHA256SUMS'), `${sum}  checkd-agent-linux-x86_64\n${sum}  checkd-agent-windows-x86_64.exe\n`)
    const backend = fake('site', (request) => {
      if (request.startsWith('GET contactgroups')) return []
      if (request === 'GET contacts\nColumns: name') return [['ops'], ['viewer']]
      if (request.startsWith('GET hosts\nColumns: name address\nFilter: name = ')) return request.endsWith('= web1') ? [['web1', '192.0.2.21']] : []
      if (request.startsWith('GET hosts\nColumns: name\nFilter: name = ')) return request.endsWith('= web1') || request.endsWith('= win1') ? [[request.split('= ')[1]]] : []
      return []
    })
    let reloads = 0
    const agents = new Agents(backend, { dir: join(dir, 'agents'), engine, ca: join(dir, 'ca.crt') }, async () => {
      reloads++
    })
    const store = new Store(':memory:')
    const app = buildApp({
      backends: [backend], store, events: new Events([]), roles: new RolesConfig(roles), limiter: new Limiter(), cookieSecure: false, devUser: 'ops',
      agents: new Map([['site', agents]]), agentBin: join(dir, 'bin'), agentBase, agentListen, agentUpdate,
      ...extra,
    })
    const post = (body: unknown) => app.request('/api/v1/agents/site', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }, body: JSON.stringify(body) })
    return { dir, app, post, store, reloads: () => reloads }
  }

  it('makes a token, reloads, and gives a command whose code works once', async () => {
    const { dir, app, post, reloads } = site({ authorized_for_config_edit: ['ops'] })
    const made = await post({ host: 'web1', os: 'linux', nrpe: true, plugins: true })
    expect(made.status).toBe(200)
    const { command } = (await made.json()) as { command: string }
    expect(command).toMatch(/^curl -fsSL --connect-timeout 10 --proto '=https' 'https:\/\/nuthatch\.example\.test\/agent\/install\/[A-Za-z0-9_-]{24}' \| sudo sh$/)
    // Nothing moves yet: a new token, and no reload.
    expect(reloads()).toBe(0)
    const token = readFileSync(join(dir, 'agents', 'web1.new'), 'utf8').trim()
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(statSync(join(dir, 'agents', 'web1.new')).mode & 0o777).toBe(0o640)
    const path = new URL(urlOf(command)).pathname
    // A look ahead leaves the code as it is.
    expect((await app.request(path, { method: 'HEAD' })).status).toBe(200)
    const script = await app.request(path)
    expect(script.status).toBe(200)
    const text = await script.text()
    expect(text).toContain(token)
    expect(text).toContain('--engine engine.example.test:4730 --name web1')
    expect(text).toContain('--restrict-path /usr/lib/nagios/plugins')
    expect(text).toContain('nagios-nrpe-server')
    expect(text).toContain(createHash('sha256').update('ELF').digest('hex'))
    // A shell reads it.
    const file = join(dir, 'install.sh')
    writeFileSync(file, text)
    expect(execFileSync('sh', ['-n', file]).toString()).toBe('')
    // Once only.
    expect((await app.request(path)).status).toBe(404)
    const listed = await app.request('/api/v1/agents/site')
    // Waiting, and how far it came: fetched, from where, to which engine.
    const [row] = ((await listed.json()) as { agents: Record<string, unknown>[] }).agents
    expect(row).toMatchObject({ host: 'web1', waiting: true, from: 'nuthatch.example.test', engine: 'engine.example.test:4730' })
    expect(row?.fetched).toBeGreaterThanOrEqual(Number(row?.made))
  })

  it('updates an agent when asked for, or always with update = "auto", and only for its own token', async () => {
    const sum = createHash('sha256').update('ELF').digest('hex')
    const old = createHash('sha256').update('older').digest('hex')
    const setUp = (auto: boolean) => {
      const s = site({ authorized_for_config_edit: ['ops'] }, undefined, undefined, undefined, auto)
      writeFileSync(join(s.dir, 'agents', 'web1.token'), 'the-token\n')
      writeFileSync(join(s.dir, 'agents', 'web1.inventory.json'), '{"agent":"0.1.0+aaaaaaa","version":1}')
      writeFileSync(join(s.dir, 'bin', 'VERSION'), '0.1.0+bbbbbbb\n')
      const ask = (have: string, token = 'the-token', arch = 'x86_64', host = 'web1') =>
        s.app.request(`/agent/update/site/${host}?arch=${arch}&have=${have}`, token ? { headers: { authorization: `Bearer ${token}` } } : {})
      const row = async () => ((await (await s.app.request('/api/v1/agents/site')).json()) as { agents: Record<string, unknown>[] }).agents[0]
      return { ...s, ask, row }
    }
    const { app, ask, row, store, dir } = setUp(false)
    for (const wrong of [await ask(old, 'not-it'), await ask(old, ''), await ask(old, 'the-token', 'x86_64', 'win1')]) expect(wrong.status).toBe(404)
    // Not asked for: nothing, though it is older; and now it is known to ask.
    expect(await (await ask(old)).text()).toBe('none\n')
    expect(await row()).toMatchObject({ host: 'web1', version: '0.1.0+aaaaaaa', current: '0.1.0+bbbbbbb', updater: true })
    expect((await row())?.updating).toBeUndefined()
    const asked = await app.request('/api/v1/agents/site/web1/update', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }, body: '{}' })
    expect(asked.status).toBe(200)
    expect(await row()).toMatchObject({ updating: true })
    // Kept beside the token: a restart of nuthatch does not forget it.
    expect(existsSync(join(dir, 'agents', 'web1.update'))).toBe(true)
    expect(existsSync(join(dir, 'agents', 'web1.asked'))).toBe(true)
    expect(await (await ask(old, 'the-token', 'mips')).text()).toBe('none\n')
    expect(await (await ask(old)).text()).toBe(`update checkd-agent-linux-x86_64 ${sum}\n`)
    // Until it has it.
    expect(await (await ask(old)).text()).toBe(`update checkd-agent-linux-x86_64 ${sum}\n`)
    expect(await (await ask(sum)).text()).toBe('none\n')
    expect((await row())?.updating).toBeUndefined()
    expect(existsSync(join(dir, 'agents', 'web1.update'))).toBe(false)
    expect(store.auditTail(10).map((a) => a.action)).toEqual(expect.arrayContaining(['agent update asked', 'agent update fetched']))
    const noAgent = await app.request('/api/v1/agents/site/win1/update', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }, body: '{}' })
    expect(noAgent.status).toBe(400)
    // Automatic only for agents that take signed binaries alone: this one does not.
    const auto = setUp(true)
    expect(await (await auto.ask(old)).text()).toBe('none\n')
    // nuthatch's own listener lets the asking through, and nothing else new.
    const reached: string[] = []
    const only = hostsOnly((request) => {
      reached.push(new URL(request.url).pathname)
      return new Response('ok')
    })
    for (const path of ['/agent/update/site/web1', '/agent/update/site/web1/x', '/agent/update/site']) await only(new Request(`https://h${path}?arch=x86_64`))
    expect(reached).toEqual(['/agent/update/site/web1'])
  })

  it('lets a machine join by a code, once someone approves it, and not before', async () => {
    const s = site({ authorized_for_config_edit: ['ops'] })
    const json = { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }
    const api = async (method: string, path: string, body?: unknown) => {
      const answer = await s.app.request(`/api/v1/agents/site/joins${path}`, { method, headers: json, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: answer.status, body: (await answer.json()) as Record<string, unknown> }
    }
    const ask = (code: string, name: string) => s.app.request(`/agent/join/${code}`, { method: 'POST', body: new URLSearchParams({ name, os: 'Debian GNU/Linux 13', arch: 'x86_64' }) })
    const wait = (ticket: string) => s.app.request(`/agent/join/wait/${ticket}`)

    // A code for one machine: shown once, as a command.
    const made = await api('POST', '', { hours: 2 })
    expect(made.status).toBe(200)
    const command = made.body.command as string
    expect(command).toMatch(/^curl -fsSL --connect-timeout 10 --proto '=https' 'https:\/\/nuthatch\.example\.test\/agent\/join\/[A-Za-z0-9_-]{24}' \| sudo sh$/)
    const code = /join\/([A-Za-z0-9_-]+)'/.exec(command)?.[1] ?? ''
    expect((await api('GET', '')).body.codes).toMatchObject([{ id: made.body.id, uses: 1, used: 0, by: 'ops' }])
    expect(JSON.stringify((await api('GET', '')).body)).not.toContain(code)
    // The script it fetches asks, and a shell reads it.
    const script = await (await s.app.request(`/agent/join/${code}`)).text()
    expect(script).toContain(`'https://nuthatch.example.test/agent/join/${code}'`)
    writeFileSync(join(s.dir, 'join.sh'), script)
    expect(execFileSync('sh', ['-n', join(s.dir, 'join.sh')]).toString()).toBe('')

    // It asks: a ticket; the code is used up; nothing installed yet.
    const asked = await ask(code, 'web1')
    expect(asked.status).toBe(200)
    const ticket = await asked.text()
    expect((await ask(code, 'web2')).status).toBe(404)
    expect((await wait(ticket)).status).toBe(202)
    expect(existsSync(join(s.dir, 'agents', 'web1.new'))).toBe(false)
    const waiting = (await api('GET', '')).body.waiting as { id: string; name: string; os: string }[]
    expect(waiting).toMatchObject([{ name: 'web1', os: 'Debian GNU/Linux 13', arch: 'x86_64' }])

    // A host the engine has already: approved again, knowingly, only.
    const known = await api('POST', `/waiting/${waiting[0]?.id}`, { approve: true })
    expect([known.status, known.body.error]).toEqual([400, 'web1 is in the engine already, at 192.0.2.21: approve again to have its checks run by this machine'])
    expect(existsSync(join(s.dir, 'agents', 'web1.new'))).toBe(false)
    // Approved: the install script, once, with the host's own token.
    expect((await api('POST', `/waiting/${waiting[0]?.id}`, { approve: true, existing: true })).status).toBe(200)
    const approved = await wait(ticket)
    expect(approved.status).toBe(200)
    const install = await approved.text()
    const token = readFileSync(join(s.dir, 'agents', 'web1.new'), 'utf8').trim()
    expect(install).toContain(token)
    expect(install).toContain('--name web1')
    expect((await wait(ticket)).status).toBe(404)
    expect(s.store.auditTail(10).map((a) => a.action)).toEqual(expect.arrayContaining(['agent join code', 'agent join asked', 'agent join approved']))
    // Another machine asking as web1 now cannot take its pending token.
    const again = await api('POST', '', {})
    const codeA = /join\/([A-Za-z0-9_-]+)'/.exec(again.body.command as string)?.[1] ?? ''
    await ask(codeA, 'web1')
    const [squat] = (await api('GET', '')).body.waiting as { id: string }[]
    const taken = await api('POST', `/waiting/${squat?.id}`, { approve: true, existing: true })
    expect([taken.status, taken.body.error]).toEqual([400, 'web1 has an agent being installed: remove it first'])
    expect(readFileSync(join(s.dir, 'agents', 'web1.new'), 'utf8').trim()).toBe(token)
    await api('POST', `/waiting/${squat?.id}`, { approve: false })
    // What a machine says is shown without controls or format characters.
    const fmt = await api('POST', '', {})
    const codeF = /join\/([A-Za-z0-9_-]+)'/.exec(fmt.body.command as string)?.[1] ?? ''
    await s.app.request(`/agent/join/${codeF}`, { method: 'POST', body: new URLSearchParams({ name: 'box9', os: 'Debian\u202e 192.0.2.5 \u200b13', arch: 'x86\u0085_64' }) })
    expect((await api('GET', '')).body.waiting).toMatchObject([{ name: 'box9', os: 'Debian 192.0.2.5 13', arch: 'x86_64' }])

    // Refused; and a host the engine does not have, with no config kept here.
    const two = await api('POST', '', { uses: 3 })
    const code2 = /join\/([A-Za-z0-9_-]+)'/.exec(two.body.command as string)?.[1] ?? ''
    const t1 = await (await ask(code2, 'box1')).text()
    const t2 = await (await ask(code2, 'box2')).text()
    const listed = (await api('GET', '')).body.waiting as { id: string; name: string }[]
    const w1 = listed.find((w) => w.name === 'box1')
    const w2 = listed.find((w) => w.name === 'box2')
    expect((await api('POST', `/waiting/${w1?.id}`, { approve: false })).status).toBe(200)
    expect((await wait(t1)).status).toBe(403)
    const unknown = await api('POST', `/waiting/${w2?.id}`, { approve: true })
    expect([unknown.status, unknown.body.error]).toEqual([400, 'the engine has no host box2, and nuthatch does not keep its config: add the host there first'])
    expect((await api('POST', `/waiting/${w2?.id}`, { approve: true, host: 'bad name' })).status).toBe(400)
    // Taken back: what waits by it is no longer waited for, and the code fetches nothing.
    expect((await api('DELETE', `/${two.body.id}`)).status).toBe(200)
    expect((await wait(t2)).status).toBe(404)
    expect((await s.app.request(`/agent/join/${code2}`)).status).toBe(404)
    expect((await ask(code2, 'box3')).status).toBe(404)

    // Not a name; not for those without config_edit.
    const three = await api('POST', '', {})
    const code3 = /join\/([A-Za-z0-9_-]+)'/.exec(three.body.command as string)?.[1] ?? ''
    expect((await ask(code3, '../etc')).status).toBe(404)
    expect((await api('POST', '', { hours: 0 })).status).toBe(400)
    const viewer = site({})
    expect((await viewer.app.request('/api/v1/agents/site/joins', { headers: json })).status).toBe(403)

    // nuthatch's own listener for hosts lets joining through, and nothing else new.
    const reached: string[] = []
    const only = hostsOnly((request) => {
      reached.push(`${request.method} ${new URL(request.url).pathname}`)
      return new Response('ok')
    })
    for (const [method, path] of [['GET', `/agent/join/${code3}`], ['POST', `/agent/join/${code3}`], ['GET', '/agent/join/wait/abc'], ['POST', '/agent/join/wait/abc'], ['POST', '/agent/install/x'], ['GET', '/api/v1/agents/site/joins']] as const) {
      await only(new Request(`https://h${path}`, { method }))
    }
    expect(reached).toEqual([`GET /agent/join/${code3}`, `POST /agent/join/${code3}`, 'GET /agent/join/wait/abc'])
  })

  it('signs the binaries with a key made here, and agents installed with it take only those, later than theirs', async () => {
    const sum = createHash('sha256').update('ELF').digest('hex')
    const old = createHash('sha256').update('older').digest('hex')
    const s = site({ authorized_for_config_edit: ['ops'] }, undefined, undefined, undefined, true)
    const json = { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }
    const call = async (method: string, path: string, body?: unknown) => {
      const answer = await s.app.request(`/api/v1/agent-signing${path}`, { method, headers: json, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: answer.status, body: (await answer.json()) as Record<string, unknown> }
    }
    expect((await call('GET', '')).body).toEqual({ current: false, unsigned: [] })
    const made = await call('PUT', '/key', { make: true })
    expect(made.status).toBe(200)
    const signer = made.body.signer as { id: string; algorithm: string; self_signed: boolean; subject: string }
    expect(signer).toMatchObject({ algorithm: 'Ed25519', self_signed: true, subject: 'nuthatch agent signing' })
    expect(signer.id).toMatch(/^[0-9a-f]{64}$/)
    expect(made.body).toMatchObject({ current: false, unsigned: ['checkd-agent-linux-x86_64'] })

    writeFileSync(join(s.dir, 'agents', 'web1.token'), 'the-token\n')
    const ask = (query: string) => s.app.request(`/agent/update/site/web1?arch=x86_64&${query}`, { headers: { authorization: 'Bearer the-token' } })
    // Not signed yet: nothing, not even to an agent asked to update.
    writeFileSync(join(s.dir, 'agents', 'web1.update'), '')
    expect(await (await ask(`have=${old}`)).text()).toBe('none\n')

    const signed = await call('POST', '/sign')
    expect(signed.body).toMatchObject({ current: true, unsigned: [] })
    const store = s.store
    const at = (JSON.parse(store.pref('', 'agent-signatures') ?? '{}') as { at: number }).at
    // An agent with nuthatch's key, updated without asking (update = "auto").
    rmSync(join(s.dir, 'agents', 'web1.update'))
    const answer = (await (await ask(`have=${old}&signer=${signer.id}`)).text()).trim().split(' ')
    expect(answer.slice(0, 4)).toEqual(['update', 'checkd-agent-linux-x86_64', sum, String(at)])
    const cert = new X509Certificate(JSON.parse(store.pref('', 'agent-signing') ?? '{}').cert)
    expect(cryptoVerify(null, Buffer.from(statement('checkd-agent-linux-x86_64', sum, at)), cert.publicKey, Buffer.from(answer[4] ?? '', 'hex'))).toBe(true)
    // The row says it takes signed binaries.
    const row = async () => ((await (await s.app.request('/api/v1/agents/site')).json()) as { agents: Record<string, unknown>[] }).agents[0]
    expect(await row()).toMatchObject({ host: 'web1', updater: true, signs: true })
    // An agent of another key: nothing it would refuse.
    expect(await (await ask(`have=${old}&signer=${'ab'.repeat(32)}`)).text()).toBe('none\n')
    expect(await row()).toMatchObject({ signs: false })
    // An agent without a key is not updated without asking; asked, it is.
    expect(await (await ask(`have=${old}`)).text()).toBe('none\n')
    writeFileSync(join(s.dir, 'agents', 'web1.update'), '')
    expect(await (await ask(`have=${old}`)).text()).toBe(`update checkd-agent-linux-x86_64 ${sum}\n`)
    // One that went back from it: not offered again, and no longer updating.
    expect(await (await ask(`have=${old}&signer=${signer.id}&refused=${sum}`)).text()).toBe('none\n')
    expect(await row()).toMatchObject({ refused: true })
    expect((await row())?.updating).toBeUndefined()

    // Its installer: the signed SHA-256, the certificate, and the time of the signature.
    const { command } = (await (await s.post({ host: 'web1', os: 'linux' })).json()) as { command: string }
    const script = await (await s.app.request(new URL(urlOf(command)).pathname)).text()
    expect(script).toContain('--update-signer /etc/checkd-agent/signer.crt')
    expect(script).toContain(cert.toString().trim().split('\n')[1])
    expect(script).toContain(`signed='${at}'`)
    writeFileSync(join(s.dir, 'install.sh'), script)
    expect(execFileSync('sh', ['-n', join(s.dir, 'install.sh')]).toString()).toBe('')

    // The binary changed after: not signed, and not signed while SHA256SUMS says otherwise.
    writeFileSync(join(s.dir, 'bin', 'checkd-agent-linux-x86_64'), 'ELF2')
    expect((await call('POST', '/sign')).status).toBe(400)
    const other = createHash('sha256').update('ELF2').digest('hex')
    writeFileSync(join(s.dir, 'bin', 'SHA256SUMS'), `${other}  checkd-agent-linux-x86_64\n`)
    expect((await call('GET', '')).body).toMatchObject({ current: false, unsigned: ['checkd-agent-linux-x86_64'] })
    expect(await (await ask(`have=${old}&signer=${signer.id}`)).text()).toBe('none\n')
    const fresh = s.app.request(new URL(urlOf(((await (await s.post({ host: 'web1', os: 'linux' })).json()) as { command: string }).command)).pathname)
    expect(await (await fresh).text()).toContain('nuthatch has no signed $file')
    // Signed again: later than before.
    await call('POST', '/sign')
    expect((JSON.parse(store.pref('', 'agent-signatures') ?? '{}') as { at: number }).at).toBeGreaterThan(at)

    // A key replaced or removed: what it signed is gone, its time kept.
    const removed = await call('DELETE', '/key')
    expect(removed.body).toEqual({ current: false, unsigned: [] })
    writeFileSync(join(s.dir, 'agents', 'web1.update'), '')
    expect(await (await ask(`have=${old}`)).text()).toBe(`update checkd-agent-linux-x86_64 ${other}\n`)
    expect(store.auditTail(10).map((a) => a.action)).toEqual(expect.arrayContaining(['agent signing key', 'agent binaries signed']))
  })

  it('takes keys kept away from nuthatch: their certificates, their signatures, and a handover from a lost key', async () => {
    const sum = createHash('sha256').update('ELF').digest('hex')
    const old = createHash('sha256').update('older').digest('hex')
    const s = site({ authorized_for_config_edit: ['ops'] }, undefined, undefined, undefined, true)
    const json = { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }
    const call = async (method: string, path: string, body?: unknown) => {
      const answer = await s.app.request(`/api/v1/agent-signing${path}`, { method, headers: json, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: answer.status, body: (await answer.json()) as Record<string, unknown> }
    }
    const idOf = (cert: string) => createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
    const [signing, recovery, lost, stranger] = [selfSigned('checkd agent signing key'), selfSigned('checkd agent recovery key'), selfSigned('new'), selfSigned('stranger')]

    // One certificate for each of two keys, in their places.
    expect((await call('PUT', '/offline', { signing: signing.cert })).status).toBe(400)
    expect((await call('PUT', '/offline', { signing: signing.cert, recovery: signing.cert })).status).toBe(400)
    expect((await call('PUT', '/offline', { signing: signing.cert + recovery.cert, recovery: recovery.cert })).status).toBe(400)
    const swapped = await call('PUT', '/offline', { signing: recovery.cert, recovery: signing.cert })
    expect([swapped.status, swapped.body.error]).toEqual([400, 'the signing key’s and the recovery key’s certificates are the other way round'])
    const given = await call('PUT', '/offline', { signing: signing.cert, recovery: recovery.cert })
    expect(given.status).toBe(200)
    expect(given.body).toMatchObject({ mode: 'offline', current: false, unsigned: ['checkd-agent-linux-x86_64'] })
    expect((given.body.signers as { id: string }[]).map((k) => k.id)).toEqual([idOf(signing.cert), idOf(recovery.cert)])
    expect(given.body.signer).toBeUndefined()
    // nuthatch signs nothing itself.
    expect((await call('POST', '/sign')).status).toBe(400)

    // Signed where they were built: a line by a stranger, or for another sum, is not taken.
    const line = (key: string, file: string, s2: string, t: number) => `${file} ${s2} ${t} ${signBinary(key, file, s2, t)}`
    writeFileSync(join(s.dir, 'bin', 'SIGNATURES'), [line(stranger.key, 'checkd-agent-linux-x86_64', sum, 1000), line(signing.key, 'checkd-agent-windows-x86_64.exe', sum, 1000)].join('\n'))
    expect((await call('GET', '')).body).toMatchObject({ current: false })
    writeFileSync(join(s.dir, 'bin', 'SIGNATURES'), `${line(signing.key, 'checkd-agent-linux-x86_64', sum, 1000)}\nnonsense\n`)
    expect((await call('GET', '')).body).toMatchObject({ current: true, unsigned: [], signed: { at: 1000_000 } })

    writeFileSync(join(s.dir, 'agents', 'web1.token'), 'the-token\n')
    const ask = (query: string) => s.app.request(`/agent/update/site/web1?arch=x86_64&${query}`, { headers: { authorization: 'Bearer the-token' } })
    const both = `${idOf(signing.cert)},${idOf(recovery.cert)}`
    expect(await (await ask(`have=${old}&signer=${both}&keys=1`)).text()).toBe(`update checkd-agent-linux-x86_64 ${sum} 1000 ${signBinary(signing.key, 'checkd-agent-linux-x86_64', sum, 1000)}\n`)
    expect(await (await ask(`have=${old}&signer=${idOf(stranger.cert)}`)).text()).toBe('none\n')
    // Installs pin both keys.
    const { command } = (await (await s.post({ host: 'web1', os: 'linux' })).json()) as { command: string }
    const script = await (await s.app.request(new URL(urlOf(command)).pathname)).text()
    expect(script).toContain('--update-signer /etc/checkd-agent/signer.crt')
    for (const cert of [signing.cert, recovery.cert]) expect(script).toContain(cert.trim().split('\n')[1])
    expect(script).toContain(`signed='1000'`)

    // The signing key is lost: a handover the recovery key signs.
    writeFileSync(join(s.dir, 'bin', 'KEYS'), signHandover(stranger.key, [lost.cert, recovery.cert], 2000))
    const refused = await call('GET', '')
    expect((refused.body.signers as { id: string }[]).map((k) => k.id)).toEqual([idOf(signing.cert), idOf(recovery.cert)])
    expect(s.store.auditTail(5).find((a) => a.action === 'agent signing keys refused')?.detail).toContain('not signed by the recovery key')
    // With what agents would refuse after its signature (a space, a CR): refused here too.
    for (const tail of [' ', '\r\n']) {
      writeFileSync(join(s.dir, 'bin', 'KEYS'), signHandover(recovery.key, [lost.cert, recovery.cert], 2000).replace(/\n$/, tail))
      expect(((await call('GET', '')).body.signers as { id: string }[]).map((k) => k.id)).toEqual([idOf(signing.cert), idOf(recovery.cert)])
    }
    const keys = signHandover(recovery.key, [lost.cert, recovery.cert], 2000)
    writeFileSync(join(s.dir, 'bin', 'KEYS'), keys)
    const taken = await call('GET', '')
    expect((taken.body.signers as { id: string }[]).map((k) => k.id)).toEqual([idOf(lost.cert), idOf(recovery.cert)])
    expect(taken.body).toMatchObject({ keys_at: 2000_000, current: false })
    expect(s.store.auditTail(5).find((a) => a.action === 'agent signing keys handed over')).toBeDefined()
    // What the lost key signed is no longer served; an agent of the old keys gets the handover first.
    const handed = `keys ${Buffer.from(keys).toString('hex')}\n`
    expect(await (await ask(`have=${old}&signer=${both}&keys=1`)).text()).toBe(`${handed}none\n`)
    // Not to one that cannot take it.
    expect(await (await ask(`have=${old}&signer=${both}`)).text()).toBe('none\n')
    // Signed with the new key: the handover and the update in one answer; an agent with the new keys gets the update alone.
    writeFileSync(join(s.dir, 'bin', 'SIGNATURES'), line(lost.key, 'checkd-agent-linux-x86_64', sum, 2001))
    const update = `update checkd-agent-linux-x86_64 ${sum} 2001 ${signBinary(lost.key, 'checkd-agent-linux-x86_64', sum, 2001)}\n`
    expect(await (await ask(`have=${old}&signer=${both}&keys=1`)).text()).toBe(`${handed}${update}`)
    expect(await (await ask(`have=${old}&signer=${idOf(lost.cert)},${idOf(recovery.cert)}&keys=1`)).text()).toBe(update)
    // An older handover is not taken again; nor one the signing key signs, or one from the future.
    for (const text of [signHandover(recovery.key, [stranger.cert, recovery.cert], 1500), signHandover(lost.key, [stranger.cert, recovery.cert], 2500), signHandover(recovery.key, [stranger.cert, recovery.cert], Math.floor(Date.now() / 1000) + 3 * 86400)]) {
      writeFileSync(join(s.dir, 'bin', 'KEYS'), text)
      expect(((await call('GET', '')).body.signers as { id: string }[]).map((k) => k.id)).toEqual([idOf(lost.cert), idOf(recovery.cert)])
    }

    // Lost again: a second handover. Each agent is given the one that leads on from its own keys.
    const third = selfSigned('third')
    const keys2 = signHandover(recovery.key, [third.cert, recovery.cert], 3000)
    writeFileSync(join(s.dir, 'bin', 'KEYS'), keys2)
    expect(((await call('GET', '')).body.signers as { id: string }[]).map((k) => k.id)).toEqual([idOf(third.cert), idOf(recovery.cert)])
    writeFileSync(join(s.dir, 'bin', 'SIGNATURES'), line(third.key, 'checkd-agent-linux-x86_64', sum, 3001))
    const update3 = `update checkd-agent-linux-x86_64 ${sum} 3001 ${signBinary(third.key, 'checkd-agent-linux-x86_64', sum, 3001)}\n`
    expect(await (await ask(`have=${old}&signer=${both}&keys=1`)).text()).toBe(`${handed}none\n`)
    expect(await (await ask(`have=${old}&signer=${idOf(lost.cert)},${idOf(recovery.cert)}&keys=1`)).text()).toBe(`keys ${Buffer.from(keys2).toString('hex')}\n${update3}`)
    const now3 = `${idOf(third.cert)},${idOf(recovery.cert)}`
    expect(await (await ask(`have=${old}&signer=${now3}&keys=1`)).text()).toBe(update3)
    // An agent installed now is told how far the keys have come, and is given no handover.
    const { command: again } = (await (await s.post({ host: 'web1', os: 'linux' })).json()) as { command: string }
    const fresh = await (await s.app.request(new URL(urlOf(again)).pathname)).text()
    expect(fresh).toContain('checkd-agent keys at 3000')
    expect(fresh).toContain(third.cert.trim().split('\n')[1])
    expect(fresh).not.toContain(signing.cert.trim().split('\n')[1])

    // Offline keys are not replaced by others, or by a key kept here, without being removed first.
    // A handover back to a key handed over from before is refused.
    writeFileSync(join(s.dir, 'bin', 'KEYS'), signHandover(recovery.key, [lost.cert, recovery.cert], 4000))
    expect(((await call('GET', '')).body.signers as { id: string }[]).map((k) => k.id)).toEqual([idOf(third.cert), idOf(recovery.cert)])
    expect(s.store.auditTail(3).find((a) => a.action === 'agent signing keys refused')?.detail).toContain('hands back')
    expect((await call('PUT', '/offline', { signing: stranger.cert, recovery: lost.cert })).status).toBe(400)
    expect((await call('PUT', '/key', { make: true })).status).toBe(400)
  })

  it('hands a key kept here over to offline keys, for the agents installed with it', async () => {
    const s = site({ authorized_for_config_edit: ['ops'] })
    const json = { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }
    const made = (await (await s.app.request('/api/v1/agent-signing/key', { method: 'PUT', headers: json, body: '{"make":true}' })).json()) as { signer: { id: string } }
    const here = new X509Certificate((JSON.parse(s.store.pref('', 'agent-signing') ?? '{}') as { cert: string }).cert)
    const [signing, recovery] = [selfSigned('s'), selfSigned('r')]
    const moved = (await (await s.app.request('/api/v1/agent-signing/offline', { method: 'PUT', headers: json, body: JSON.stringify({ signing: signing.cert, recovery: recovery.cert }) })).json()) as Record<string, unknown>
    expect(moved).toMatchObject({ mode: 'offline' })
    expect(s.store.pref('', 'agent-signing')).toBe('')
    expect(s.store.auditTail(3).find((a) => a.action === 'agent signing keys')?.detail).toContain('handed over from the key kept here')
    writeFileSync(join(s.dir, 'agents', 'web1.token'), 'the-token\n')
    const answer = await (await s.app.request(`/agent/update/site/web1?arch=x86_64&have=${'0'.repeat(64)}&signer=${made.signer.id}&keys=1`, { headers: { authorization: 'Bearer the-token' } })).text()
    const [first, rest] = answer.split('\n')
    const text = Buffer.from(first?.replace(/^keys /, '') ?? '', 'hex').toString()
    const cut = text.lastIndexOf('signature ')
    expect(cryptoVerify(null, Buffer.from(text.slice(0, cut)), here.publicKey, Buffer.from(text.slice(cut + 10).trim(), 'hex'))).toBe(true)
    expect(text).toContain(signing.cert.trim().split('\n')[1])
    expect(rest).toBe('none')
  })

  it('tells who may sign when the binaries stay unsigned for three days, once for each build', async () => {
    const told: string[] = []
    const pusher = {
      toUser: async (user: string, m: { title: string }) => (told.push(`push ${user}: ${m.title}`), { sent: 1, gone: 0, failed: 0 }),
      toContact: async (_b: unknown, user: string) => (told.push(`contact ${user}`), []),
    } as unknown as NonNullable<Parameters<typeof buildApp>[0]['pusher']>
    const s = site({ authorized_for_config_edit: ['ops'] }, undefined, undefined, undefined, false, { pusher, unsignedEvery: 20 })
    const json = { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }
    await s.app.request('/api/v1/agent-signing/offline', { method: 'PUT', headers: json, body: JSON.stringify({ signing: selfSigned('s').cert, recovery: selfSigned('r').cert }) })
    const wait = () => new Promise((done) => setTimeout(done, 120))
    await wait()
    // Not yet three days.
    expect(told).toEqual([])
    const kept = JSON.parse(s.store.pref('', 'agent-unsigned') ?? '{}') as { since: number }
    s.store.setPref('', 'agent-unsigned', JSON.stringify({ ...kept, since: Date.now() - 4 * 86400_000 }))
    await wait()
    expect(told).toEqual(['push ops: Agent binaries not signed', 'contact ops'])
    // Once.
    await wait()
    expect(told).toHaveLength(2)
    expect(s.store.auditTail(5).find((a) => a.action === 'agent binaries not signed')?.detail).toBe('told ops')
  })

  it('takes an uploaded certificate with its key, and refuses one that is not', async () => {
    const s = site({ authorized_for_config_edit: ['ops'], authorized_for_all_hosts: ['viewer'] })
    const put = (body: unknown) => s.app.request('/api/v1/agent-signing/key', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }, body: JSON.stringify(body) })
    const a = selfSigned('ours')
    const b = selfSigned('theirs')
    const good = await put({ cert: `${a.cert}${b.cert}`, key: a.key })
    expect(good.status).toBe(200)
    expect(((await good.json()) as { signer: { subject: string } }).signer.subject).toBe('ours')
    expect(await (await put({ cert: a.cert, key: b.key })).text()).toContain('not the certificate')
    expect(await (await put({ cert: 'nothing', key: a.key })).text()).toContain('PEM')
    const { privateKey: small } = generateKeyPairSync('rsa', { modulusLength: 1024 })
    expect(await (await put({ cert: a.cert, key: small.export({ type: 'pkcs8', format: 'pem' }) })).text()).toContain('2048')
    const locked = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'x' })
    expect(await (await put({ cert: a.cert, key: locked })).text()).toContain('passphrase')
    // Signatures by an ECDSA or RSA key are as agents check them.
    for (const [type, options] of [['ec', { namedCurve: 'P-256' }], ['ec', { namedCurve: 'P-384' }], ['rsa', { modulusLength: 2048 }]] as const) {
      const pair = generateKeyPairSync(type as 'ec', options as { namedCurve: string })
      const hash = type === 'rsa' ? 'sha256' : (options as { namedCurve: string }).namedCurve === 'P-384' ? 'sha384' : 'sha256'
      const signature = signBinary(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 'f', 'aa', 7)
      expect(cryptoVerify(hash, Buffer.from(statement('f', 'aa', 7)), pair.publicKey, Buffer.from(signature, 'hex'))).toBe(true)
    }
  })

  it('installs on Linux an agent that replaces itself: its binary its own, no root after the install', async () => {
    const { app, post } = site({ authorized_for_config_edit: ['ops'] }, undefined, { port: 4731, addresses: ['192.0.2.7'], pin: { key: Buffer.alloc(32, 0xab).toString('base64'), cert: 'C' } }, ':4730')
    const { command } = (await (await post({ host: 'web1', os: 'linux' })).json()) as { command: string }
    const text = await (await app.request(new URL(urlOf(command)).pathname)).text()
    expect(text).toContain(`--update-from https://192.0.2.7:4731/agent/update/site/web1 --update-pin ${'ab'.repeat(32)}`)
    expect(text).toContain('ExecStart=/var/lib/checkd-agent/bin/checkd-agent ')
    expect(text).toContain('chown checkd-agent "$bin"')
    expect(text).not.toContain('checkd-agent-update')
    // Without a pin (a public certificate): no --update-pin.
    const plain = site({ authorized_for_config_edit: ['ops'] })
    const made = (await (await plain.post({ host: 'web1', os: 'linux' })).json()) as { command: string }
    const script = await (await plain.app.request(new URL(urlOf(made.command)).pathname)).text()
    expect(script).toContain('--update-from https://nuthatch.example.test/agent/update/site/web1')
    expect(script).not.toContain('--update-pin')
  })

  it('writes a PowerShell script for Windows', async () => {
    const { app, post } = site({ authorized_for_config_edit: ['ops'] })
    const { command } = (await (await post({ host: 'win1', os: 'windows', nrpe: true, plugins: false })).json()) as { command: string }
    expect(command).toMatch(/^\[Net\.ServicePointManager\]::SecurityProtocol='Tls12';irm -TimeoutSec 15 'https:\/\/nuthatch\.example\.test\/agent\/install\/[A-Za-z0-9_-]+' \| iex$/)
    const text = await (await app.request(new URL(urlOf(command)).pathname)).text()
    expect(text).toContain('Register-ScheduledTask')
    expect(text).toContain("-UserId 'NT AUTHORITY\\LOCALSERVICE'")
    expect(text).not.toContain('SYSTEM')
    expect(text).toContain('--token-file `"$data\\token`"')
    expect(text).not.toContain('NSClient')
    // Only checkd's own checks and what is put into its plugins directory.
    expect(text).toContain('--restrict-path `"$dir\\plugins`"')
    // It replaces itself, from a directory LOCAL SERVICE may write, and the
    // task starts it anew when it ends.
    expect(text).toContain('--update-from https://nuthatch.example.test/agent/update/site/win1')
    expect(text).toContain("icacls $bin /grant '*S-1-5-19:(OI)(CI)M'")
    expect(text).toContain("$exe = Join-Path $bin 'checkd-agent.exe'")
    expect(text).toContain('-MultipleInstances IgnoreNew')
    expect(text).not.toContain('--update-signer')
  })

  it('updates a Windows agent with the Windows binary, and signs it too', async () => {
    const s = site({ authorized_for_config_edit: ['ops'] })
    writeFileSync(join(s.dir, 'bin', 'checkd-agent-windows-x86_64.exe'), 'ELF')
    const sum = createHash('sha256').update('ELF').digest('hex')
    writeFileSync(join(s.dir, 'agents', 'win1.token'), 'the-token\n')
    writeFileSync(join(s.dir, 'agents', 'win1.update'), '')
    const ask = (query: string) => s.app.request(`/agent/update/site/win1?${query}`, { headers: { authorization: 'Bearer the-token' } })
    expect(await (await ask(`arch=x86_64&os=windows&have=${'0'.repeat(64)}`)).text()).toBe(`update checkd-agent-windows-x86_64.exe ${sum}\n`)
    expect(await (await ask(`arch=aarch64&os=windows&have=${'0'.repeat(64)}`)).text()).toBe('none\n')
    expect(await (await ask(`arch=x86_64&os=macos&have=${'0'.repeat(64)}`)).text()).toBe('none\n')
    const json = { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }
    await s.app.request('/api/v1/agent-signing/key', { method: 'PUT', headers: json, body: '{"make":true}' })
    await s.app.request('/api/v1/agent-signing/sign', { method: 'POST', headers: json })
    const { command } = (await (await s.post({ host: 'win1', os: 'windows' })).json()) as { command: string }
    const text = await (await s.app.request(new URL(urlOf(command)).pathname)).text()
    expect(text).toContain('--update-signer `"$data\\signer.crt`"')
    expect(text).toMatch(/Set-Content -Encoding ascii -Path \(Join-Path \$bin 'checkd-agent.signed'\) -Value '\d+'/)
    expect(text).toContain('-----BEGIN CERTIFICATE-----')
  })

  it('serves only the listed binaries, and is for config_edit only', async () => {
    const plain = site({ authorized_for_config_edit: ['ops'] }, 'http://nuthatch.example.test')
    expect((await plain.post({ host: 'web1', os: 'linux' })).status).toBe(400)
    expect(readdirSync(join(plain.dir, 'agents'))).toEqual([])
    const local = site({ authorized_for_config_edit: ['ops'] }, 'http://127.0.0.1:8092')
    expect((await local.post({ host: 'web1', os: 'linux' })).status).toBe(200)
    const { app, post, dir } = site({})
    expect((await app.request('/agent/bin/checkd-agent-linux-x86_64')).status).toBe(200)
    expect((await app.request('/agent/bin/notes.txt')).status).toBe(404)
    expect((await app.request('/agent/bin/..%2Fca.crt')).status).toBe(404)
    expect((await post({ host: 'web1', os: 'linux' })).status).toBe(403)
    expect((await app.request('/api/v1/agents/site')).status).toBe(403)
    const editor = site({ authorized_for_config_edit: ['ops'] })
    for (const bad of [{ host: 'nope', os: 'linux' }, { host: 'web1;x', os: 'linux' }, { host: '../x', os: 'linux' }, { host: 'web1', os: 'mac' }]) {
      expect((await editor.post(bad)).status, JSON.stringify(bad)).toBe(400)
    }
    expect(readdirSync(join(dir, 'agents'))).toEqual([])
    expect((await editor.post({ host: 'web1', os: 'linux' })).status).toBe(200)
    const removed = await editor.app.request('/api/v1/agents/site/web1', { method: 'DELETE', headers: { 'X-Requested-With': 'nuthatch' } })
    expect(removed.status).toBe(200)
    expect(readdirSync(join(editor.dir, 'agents'))).toEqual([])
  })

  it('on its own listener: pinned commands, the address chosen, and nothing but what hosts fetch', async () => {
    const certs = mkdtempSync(join(tmpdir(), 'nuthatch-tls-'))
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=nuthatch',
      '-keyout', join(certs, 'key.pem'), '-out', join(certs, 'cert.pem')], { stdio: 'ignore' })
    const pin = pinOf(readFileSync(join(certs, 'cert.pem'), 'utf8'))
    expect(pin.cert).toMatch(/^[0-9A-F]{64}$/)
    const { app, post } = site({ authorized_for_config_edit: ['ops'] }, undefined, { port: 0, addresses: ['127.0.0.1', '192.0.2.7'], pin }, ':4730')
    const listed = (await (await app.request('/api/v1/agents/site')).json()) as { addresses: string[] }
    expect(listed.addresses).toEqual(['127.0.0.1', '192.0.2.7'])
    expect((await post({ host: 'web1', os: 'linux', address: '198.51.100.1' })).status).toBe(400)

    const win = (await (await post({ host: 'win1', os: 'windows', address: '192.0.2.7' })).json()) as { command: string }
    expect(win.command).toContain(`-eq '${pin.cert}'`)
    expect(win.command).toMatch(/irm -TimeoutSec 15 'https:\/\/192\.0\.2\.7:0\/agent\/install\/[A-Za-z0-9_-]+' \| iex$/)
    const winScript = await (await app.request(new URL(urlOf(win.command)).pathname)).text()
    expect(winScript).toContain('--engine 192.0.2.7:4730')
    expect(winScript).toContain('ServerCertificateValidationCallback = $null')

    // A real TLS listener, as main.ts starts it.
    const server = createHttpsServer({ cert: readFileSync(join(certs, 'cert.pem')), key: readFileSync(join(certs, 'key.pem')) })
    const { getRequestListener } = await import('@hono/node-server')
    server.on('request', getRequestListener(hostsOnly(app.fetch)))
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const port = (server.address() as AddressInfo).port
    try {
      const made = (await (await post({ host: 'web1', os: 'linux', nrpe: true })).json()) as { command: string }
      expect(made.command).toContain(`-k --pinnedpubkey 'sha256//${pin.key}'`)
      const url = urlOf(made.command).replace(':0/', `:${port}/`)
      const curl = async (extra: string[], to: string) => {
        const { execFile } = await import('node:child_process')
        return new Promise<string>((done, failed) =>
          execFile('curl', ['-fsS', '--proto', '=https', '-k', ...extra, to], { encoding: 'utf8' }, (err, out) => (err ? failed(err) : done(out))),
        )
      }
      // A wrong pin is refused before anything is sent, and leaves the code.
      await expect(curl(['--pinnedpubkey', `sha256//${createHash('sha256').update('other').digest('base64')}`], url)).rejects.toThrow()
      const script = await curl(['--pinnedpubkey', `sha256//${pin.key}`], url)
      expect(script).toContain('--engine 127.0.0.1:4730 --name web1')
      expect(script).toContain(`--pinnedpubkey 'sha256//${pin.key}'`)
      expect(script).toContain("grep -qxF '127.0.0.1'")
      expect(script).not.toContain('wget')
      // The binaries; nothing else of the app.
      expect(await curl(['--pinnedpubkey', `sha256//${pin.key}`], `https://127.0.0.1:${port}/agent/bin/checkd-agent-linux-x86_64`)).toBe('ELF')
      for (const path of ['/api/v1/agents/site', '/api/v1/session', '/', '/login']) {
        await expect(curl([], `https://127.0.0.1:${port}${path}`), path).rejects.toThrow()
      }
    } finally {
      server.close()
    }
  })

  it('an engine through a proxy or tunnel: wss:// in the agent, and no NRPE', async () => {
    const { app, post } = site({ authorized_for_config_edit: ['ops'] }, 'https://nuthatch.example.com', undefined, 'wss://checkd.example.com/workers')
    expect((await post({ host: 'web1', os: 'linux', nrpe: true })).status).toBe(400)
    const { command } = (await (await post({ host: 'web1', os: 'linux' })).json()) as { command: string }
    const text = await (await app.request(new URL(urlOf(command)).pathname)).text()
    expect(text).toContain('--engine wss://checkd.example.com/workers --name web1')
    const win = (await (await post({ host: 'win1', os: 'windows' })).json()) as { command: string }
    expect(await (await app.request(new URL(urlOf(win.command)).pathname)).text()).toContain('--engine wss://checkd.example.com/workers')
  })

  it("a new agent's checks move to it only once it has connected; one never run is taken back", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuthatch-settle-'))
    let pools = ''
    // checkd with CHECKD_HTTP_TOKEN set answers /metrics only with it.
    const metrics = createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer t0ken') res.statusCode = 401
      res.end(res.statusCode === 401 ? '' : pools)
    })
    await new Promise<void>((done) => metrics.listen(0, '127.0.0.1', done))
    const backend = fake('site', (request) => (request.startsWith('GET hosts\nColumns: name\nFilter: name = ') ? [[request.split('= ')[1]]] : []))
    let reloads = 0
    const agents = new Agents(backend, { dir, engine: 'e:4730', ca: '', metrics: `http://127.0.0.1:${(metrics.address() as AddressInfo).port}`, metricsToken: 't0ken' }, async () => {
      reloads++
    })
    try {
      // web1 has an agent at work; a new command for it leaves that one be.
      writeFileSync(join(dir, 'web1.token'), 'old\n')
      await agents.add('web1')
      await agents.add('web2')
      pools = 'checkd_pool_workers{pool="host_web1"} 1\n'
      expect(await agents.list()).toMatchObject([{ host: 'web1', connected: true }, { host: 'web2', waiting: true, connected: false }])
      await agents.settle()
      expect(reloads).toBe(0)
      expect(readFileSync(join(dir, 'web1.token'), 'utf8')).toBe('old\n')
      // web2's agent connects: its token is the host's, and checkd reloads.
      pools = 'checkd_pool_workers{pool="host_web1"} 1\ncheckd_pool_workers{pool="waiting_web2"} 1\n'
      const web2 = readFileSync(join(dir, 'web2.new'), 'utf8')
      await agents.settle()
      expect(reloads).toBe(1)
      expect(readFileSync(join(dir, 'web2.token'), 'utf8')).toBe(web2)
      expect(existsSync(join(dir, 'web2.new'))).toBe(false)
      // web1's new command is never run: taken back after an hour.
      await agents.settle(Date.now() + 61 * 60_000)
      expect(existsSync(join(dir, 'web1.new'))).toBe(false)
      expect(readFileSync(join(dir, 'web1.token'), 'utf8')).toBe('old\n')
      expect(reloads).toBe(1)
      // Removing a waiting one needs no reload.
      await agents.add('web2')
      expect(await agents.remove('web2')).toBe(true)
      expect(reloads).toBe(2)
    } finally {
      metrics.close()
    }
  })

  it('over SSH: a login is checked before anything happens, and is kept nowhere', async () => {
    const { app } = site({ authorized_for_config_edit: ['ops'] })
    const ssh = (login: Record<string, unknown>) =>
      app.request('/api/v1/agents/site/ssh', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }, body: JSON.stringify({ host: 'web1', os: 'linux', ssh: login }) })
    const base = { address: '127.0.0.1', port: 1, user: 'admin', password: 'secret-pass', fingerprint: 'SHA256:x' }
    for (const bad of [{ ...base, user: '-oProxyCommand=x' }, { ...base, address: '-oProxyCommand=x' }, { ...base, port: 70000 }, { ...base, password: undefined }, { ...base, key: 'k' }]) {
      expect((await ssh(bad)).status, JSON.stringify(bad)).toBe(400)
    }
    // Nothing answers there: no key to match, so no login is tried.
    const nobody = await ssh(base)
    expect(nobody.status).toBe(400)
    expect(await nobody.text()).toContain('not the one shown')
    const keys = await app.request('/api/v1/agents/site/ssh-keys', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }, body: JSON.stringify({ address: '127.0.0.1', port: 1 }) })
    expect(keys.status).toBe(400)
    expect((await app.request('/api/v1/agents/jobs/nope')).status).toBe(404)
    const viewer = site({})
    expect((await viewer.app.request('/api/v1/agents/site/ssh-keys', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nuthatch' }, body: JSON.stringify({ address: '127.0.0.1' }) })).status).toBe(403)
  })
})

describe('checks proposed from an inventory', () => {
  const linux = {
    version: 1,
    os: { family: 'linux', name: 'Debian GNU/Linux 12 (bookworm)', id: 'debian', version: '12', kernel: '6.1.0', arch: 'x86_64' },
    hostname: 'web1',
    cpus: 4,
    memory: 8 * 1024 ** 3,
    disks: [
      { path: '/', fs: 'ext4', size: 100 * 1024 ** 3, used_pct: 40 },
      { path: '/boot/efi', fs: 'vfat', size: 512 * 1024 ** 2, used_pct: 1 },
      { path: '/tiny', fs: 'ext4', size: 1024, used_pct: 1 },
      { path: '/x;rm -rf /', fs: 'ext4', size: 100 * 1024 ** 3, used_pct: 1 },
    ],
    services: [
      { name: 'nginx.service', description: 'A high performance web server' },
      { name: 'postgresql@15-main.service', description: 'PostgreSQL Cluster 15-main' },
      { name: 'ssh.service', description: 'OpenBSD Secure Shell server' },
      { name: 'systemd-journald.service', description: 'Journal Service' },
      { name: 'myapp.service', description: 'My app' },
      { name: '$(reboot).service', description: 'x' },
      { name: '--now', description: 'x' },
    ],
    ports: [{ port: 22, address: '0.0.0.0' }],
  }

  it('in a container: the processor in the base, not the host’s load', () => {
    const base = (inventory: Record<string, unknown>) =>
      plan(readInventory(JSON.stringify(inventory))!)
        .filter((p) => p.base)
        .map((p) => p.check_command)
    const lxc = { ...linux, cpus: 2, container: 'lxc' }
    expect(base(lxc)).toEqual(['nuthatch_disk!/!85!95', 'nuthatch_disk!/boot/efi!85!95', 'nuthatch_memory!90!95', 'nuthatch_cpu!90!98'])
    expect(plan(readInventory(JSON.stringify(lxc))!).find((p) => p.key === 'cpu')?.why).toBe('2 processors, in a container (lxc)')
    expect(plan(readInventory(JSON.stringify(lxc))!).some((p) => p.key === 'load')).toBe(false)
    // An older agent says nothing, but its LXC consoles do; they are no
    // service worth a check either.
    const older = { ...linux, services: [...linux.services, { name: 'container-getty@1.service', description: 'Container Getty on /dev/pts/1' }] }
    expect(base(older)).toContain('nuthatch_cpu!90!98')
    expect(plan(readInventory(JSON.stringify(older))!).some((p) => p.check_command.includes('container-getty'))).toBe(false)
    // What it says is a word, nothing more.
    expect(readInventory(JSON.stringify({ ...linux, container: 'lxc; reboot' }))?.container).toBe('')
    expect(base({ ...linux, container: '' })).toContain('nuthatch_load!12,10,8!24,20,16')
  })

  it('reads an inventory, and leaves out what cannot go into a command', () => {
    const inventory = readInventory(JSON.stringify(linux))
    expect(inventory?.os.family).toBe('linux')
    expect(readInventory('not json')).toBeUndefined()
    expect(readInventory('{"os": null}')).toBeUndefined()
    const planned = plan(inventory!)
    const base = planned.filter((p) => p.base).map((p) => p.check_command)
    expect(base).toEqual(['nuthatch_disk!/!85!95', 'nuthatch_disk!/boot/efi!85!95', 'nuthatch_memory!90!95', 'nuthatch_load!12,10,8!24,20,16'])
    const rest = Object.fromEntries(planned.filter((p) => !p.base).map((p) => [p.description, [p.check_command, p.checked]]))
    expect(rest).toEqual({
      CPU: ['nuthatch_cpu!90!98', false],
      nginx: ['nuthatch_service!nginx', true],
      'PostgreSQL 15-main': ['nuthatch_service!postgresql@15-main', true],
      'SSH server': ['nuthatch_service!ssh', false],
      'Service myapp': ['nuthatch_service!myapp', false],
    })
    // What the host has, or was set aside, is not proposed again.
    const left = openProposals(planned, [{ description: 'nginx', use: 's', check_command: 'nuthatch_service!nginx', servicegroups: [], contacts: [], contact_groups: [] }], ['cpu'])
    expect(left.map((p) => p.key)).not.toContain('service:nginx')
    expect(left.map((p) => p.key)).not.toContain('cpu')
  })

  it('on Windows: drives, memory and the processor; known services only', () => {
    const windows = {
      ...linux,
      os: { family: 'windows', name: 'Microsoft Windows Server 2022 Standard', id: 'windows', version: '10.0.20348', kernel: '20348', arch: '64-bit' },
      disks: [{ path: 'C:', fs: 'NTFS', size: 100 * 1024 ** 3, used_pct: 60 }],
      services: [{ name: 'W3SVC', description: 'World Wide Web Publishing Service' }, { name: 'MSSQL$EXPRESS', description: 'SQL' }, { name: 'Dnscache', description: 'DNS Client' }],
    }
    const planned = plan(readInventory(JSON.stringify(windows))!)
    expect(planned.map((p) => p.check_command)).toEqual(['nuthatch_disk!C:!85!95', 'nuthatch_memory!90!95', 'nuthatch_cpu!90!98', 'nuthatch_service!W3SVC'])
  })

  it('adds the base checks once, to a host nuthatch keeps, and only proposed checks after', async () => {
    const store = new Store(':memory:')
    const host = { name: 'web1', address: '192.0.2.1', use: 'generic-host', hostgroups: [], contacts: [], contact_groups: [], services: [] as { description: string; check_command?: string }[] }
    const changes: unknown[] = []
    const admin = {
      async state() {
        return { revision: 'r1', hosts: [host], templates: { host: ['generic-host'], service: ['generic-service'] }, extras: true }
      },
      async change(_revision: string, change: { host: typeof host }) {
        changes.push(change)
        host.services = change.host.services
        return { verified: true, applied: true, output: '' }
      },
    }
    const setup = new HostSetup(store, new Map([['site', admin as never]]))
    await setup.take('site', 'web1', JSON.stringify(linux), 100)
    expect(host.services.map((s) => s.description)).toEqual(['Disk /', 'Disk /boot/efi', 'Memory', 'Load'])
    // The same, or a newer one: no base again.
    await setup.take('site', 'web1', JSON.stringify(linux), 200)
    expect(changes).toHaveLength(1)
    const view = await setup.view('site', 'web1')
    expect(view?.managed).toBe(true)
    expect(view?.base).toEqual(['disk:/', 'disk:/boot/efi', 'memory', 'load'])
    expect(view?.proposals.map((p) => p.key)).toEqual(['cpu', 'service:nginx', 'service:postgresql@15-main', 'service:ssh', 'service:myapp'])
    // Keys only: a command sent along is nothing.
    expect(await setup.decide('site', 'web1', ['service:nginx', 'nuthatch_service!reboot'], ['service:ssh', 'made-up'])).toEqual(['service:nginx'])
    expect(host.services.at(-1)).toMatchObject({ description: 'nginx', check_command: 'nuthatch_service!nginx', use: 'generic-service' })
    expect((await setup.view('site', 'web1'))?.proposals.map((p) => p.key)).toEqual(['cpu', 'service:postgresql@15-main', 'service:myapp'])
    // A host nuthatch does not keep: shown, nothing written.
    await setup.take('site', 'other', JSON.stringify(linux), 100)
    expect((await setup.view('site', 'other'))?.managed).toBe(false)
    await expect(setup.decide('site', 'other', ['memory'], [])).rejects.toThrow()
    expect(changes).toHaveLength(2)
  })

  it('adds the base checks of two hosts at once one after the other, and tries again when refused', async () => {
    const store = new Store(':memory:')
    const make = (name: string) => ({ name, address: '192.0.2.1', use: 'generic-host', hostgroups: [], contacts: [], contact_groups: [], services: [] as { description: string }[] })
    const hosts = [make('web1'), make('web2')]
    let revision = 1
    let refuse = 0
    const admin = {
      async state() {
        return { revision: `r${revision}`, hosts, templates: { host: ['generic-host'], service: ['generic-service'] }, extras: true }
      },
      async change(base: string, change: { host: { name: string; services: { description: string }[] } }) {
        await new Promise((resolve) => setTimeout(resolve, 5))
        if (base !== `r${revision}`) throw new Error('Conflict: the config changed meanwhile')
        if (refuse > 0) {
          refuse--
          throw new Error('the engine does not take this config')
        }
        revision++
        hosts.find((h) => h.name === change.host.name)!.services = change.host.services
        return { verified: true, applied: true, output: '' }
      },
    }
    const setup = new HostSetup(store, new Map([['site', admin as never]]))
    await Promise.all([setup.take('site', 'web1', JSON.stringify(linux), 100), setup.take('site', 'web2', JSON.stringify(linux), 100)])
    expect(hosts.map((h) => h.services.length)).toEqual([4, 4])

    // Refused once: the same inventory again (as the next look does) adds them.
    hosts.push(make('web3'))
    refuse = 1
    await expect(setup.take('site', 'web3', JSON.stringify(linux), 100)).rejects.toThrow(/does not take/)
    expect(store.inventory('site', 'web3')?.base).toEqual([])
    await setup.take('site', 'web3', JSON.stringify(linux), 100)
    expect(store.inventory('site', 'web3')?.base).toHaveLength(4)
  })

  it('a check of the machine runs on its agent, a look from outside on the engine', () => {
    const choices = { commands: CATALOGUE_NAMES, contacts: [], contactgroups: [], hostgroups: [], servicegroups: [], timeperiods: [], hosts: [] }
    const known = { host: ['generic-host'], service: ['generic-service'] }
    const service = (check_command: string) => ({ description: check_command.split('!')[0], use: 'generic-service', check_command })
    const host = checkHost({ name: 'web1', address: '192.0.2.1', use: 'generic-host', services: [service('nuthatch_disk!/!85!95'), service('nuthatch_https!443!/'), service('nuthatch_aggregate!web1/x')] }, choices, known, true)
    expect(host.services.map((s) => s.run_on)).toEqual(['agent', 'engine', undefined])
    const text = hostFile(host)
    expect(text).toMatch(/_CHECKD_RUN_ON\s+agent/)
    expect(text).toMatch(/_CHECKD_RUN_ON\s+engine/)
    expect(readHostFile(text).services.map((s) => s.run_on)).toEqual(['agent', 'engine', undefined])
    // Naemon: none.
    const naemon = checkHost({ name: 'web1', address: '192.0.2.1', use: 'generic-host', services: [service('nuthatch_https!443!/')] }, choices, known, false)
    expect(naemon.services[0]?.run_on).toBeUndefined()
  })

  it('guesses the system from outside', () => {
    const port = (port: number, service: string, banner?: string): FoundPort => ({ port, service, kind: banner ? 'banner' : 'open', ...(banner ? { banner } : {}) })
    expect(guessSystem([port(22, 'SSH', 'SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u3')], 64)).toEqual({ family: 'linux', why: 'Debian' })
    expect(guessSystem([port(3389, 'RDP')], undefined)?.family).toBe('windows')
    expect(guessSystem([port(445, 'SMB')], 128)).toEqual({ family: 'windows', why: 'TTL 128' })
    expect(guessSystem([port(22, 'SSH', 'SSH-2.0-OpenSSH_for_Windows_9.5')], 128)?.family).toBe('windows')
    expect(guessSystem([port(22, 'SSH', 'SSH-2.0-OpenSSH_9.6')], 63)?.family).toBe('linux')
    expect(guessSystem([port(80, 'HTTP')], undefined)).toBeUndefined()
  })
})

describe('whether a host can reach this machine for its agent', () => {
  it('puts the address on the host\'s network first', () => {
    expect(inside('198.51.100.61', '198.51.100.0/24')).toBe(true)
    expect(inside('203.0.113.5', '198.51.100.0/24')).toBe(false)
    const interfaces = {
      lan: [{ address: '198.51.100.69', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '198.51.100.69/24' }],
      wifi: [{ address: '203.0.113.198', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '203.0.113.198/24' }],
    } as unknown as ReturnType<typeof import('node:os').networkInterfaces>
    const networks = networksOf(['198.51.100.69', '203.0.113.198'], interfaces)
    expect([...networks.values()]).toEqual(['198.51.100.0/24', '203.0.113.0/24'])
    expect(bySubnet(['198.51.100.69', '203.0.113.198'], ['203.0.113.40'], networks)).toEqual(['203.0.113.198', '198.51.100.69'])
    // Nowhere near: as they were.
    expect(bySubnet(['198.51.100.69', '203.0.113.198'], ['192.0.2.50'], networks)).toEqual(['198.51.100.69', '203.0.113.198'])
  })

  it("reads what ufw keeps out, and says what lets it in", () => {
    const etc = mkdtempSync(join(tmpdir(), 'ufw-'))
    mkdirSync(join(etc, 'ufw'))
    writeFileSync(join(etc, 'ufw', 'ufw.conf'), 'ENABLED=yes\n')
    writeFileSync(join(etc, 'ufw', 'user.rules'), ['-A ufw-user-input -p tcp --dport 22 -s 198.51.100.0/24 -j ACCEPT', '-A ufw-user-input -p tcp --dport 4731 -s 198.51.100.0/24 -j ACCEPT', '-A ufw-user-input -p tcp -m multiport --dports 5000:5800 -j ACCEPT'].join('\n'))
    // One rule for ports next to each other.
    expect(ufwGaps([4731, 4730], ['198.51.100.0/24', '203.0.113.0/24'], etc)).toEqual([
      { port: 4730, from: '198.51.100.0/24', command: 'sudo ufw allow from 198.51.100.0/24 to any port 4730 proto tcp' },
      { port: 4731, from: '203.0.113.0/24', command: 'sudo ufw allow from 203.0.113.0/24 to any port 4730:4731 proto tcp' },
      { port: 4730, from: '203.0.113.0/24', command: 'sudo ufw allow from 203.0.113.0/24 to any port 4730:4731 proto tcp' },
    ])
    expect(ufwGaps([5100], ['203.0.113.0/24'], etc)).toEqual([
    ])
    // Turned off: nothing is kept out.
    writeFileSync(join(etc, 'ufw', 'ufw.conf'), 'ENABLED=no\n')
    expect(ufwGaps([4731], ['203.0.113.0/24'], etc)).toEqual([])
    rmSync(etc, { recursive: true })
  })

  it('checks from the host, with what a host has, which ports it reaches', async () => {
    const server = createServer().listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    const open = (server.address() as { port: number }).port
    const closed = createServer().listen(0, '127.0.0.1')
    await new Promise((resolve) => closed.once('listening', resolve))
    const shut = (closed.address() as { port: number }).port
    await new Promise((resolve) => closed.close(resolve))
    const command = probeCommand('linux', ['127.0.0.1'], [open, shut])
    const output = execFileSync('sh', ['-c', command]).toString()
    server.close()
    expect(readProbe(output)).toEqual({ reached: [], missed: new Map([['127.0.0.1', [shut]]]) })
    expect(readProbe('reach 198.51.100.69\r\nmiss 203.0.113.198 4730\n')).toEqual({ reached: ['198.51.100.69'], missed: new Map([['203.0.113.198', [4730]]]) })
  })
})

describe('every notification held back for a while', () => {
  /** An engine that keeps whether it sends notifications, as the commands leave it. */
  function engine(name: string) {
    let on = 1
    const made = fake(name, () => [[on]])
    const command = made.command
    made.command = async (line) => {
      if (line.endsWith('] DISABLE_NOTIFICATIONS')) on = 0
      if (line.endsWith('] ENABLE_NOTIFICATIONS')) on = 1
      await command(line)
    }
    return made
  }
  const json = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

  it('pauses every engine, says until when, and resumes', async () => {
    const [a, b] = [engine('a'), engine('b')]
    const store = new Store(':memory:')
    const app = buildApp({ backends: [a, b], store, events: new Events([]), roles: new RolesConfig({ authorized_for_system_commands: ['ops'] }), limiter: new Limiter(), cookieSecure: false, devUser: 'ops' })
    expect(await (await app.request('/api/v1/notifications/pause')).json()).toEqual({ paused: false, may: true })
    const before = Math.floor(Date.now() / 1000)
    const paused = (await (await app.request('/api/v1/notifications/pause', json({ hours: 1 }))).json()) as { paused: boolean; until: number }
    expect(paused.paused).toBe(true)
    expect(paused.until).toBeGreaterThanOrEqual(before + 3600)
    expect(paused.until).toBeLessThanOrEqual(before + 3605)
    expect(a.sent).toEqual([expect.stringMatching(/^\[\d+\] DISABLE_NOTIFICATIONS$/)])
    expect(b.sent).toHaveLength(1)
    expect(store.auditTail(5).filter((row) => row.action === 'command' && row.user === 'ops')).toHaveLength(2)
    // Without a number it lasts until somebody resumes.
    expect(await (await app.request('/api/v1/notifications/pause', json({}))).json()).toEqual({ paused: true, may: true })
    expect(await (await app.request('/api/v1/notifications/resume', json({}))).json()).toEqual({ paused: false, may: true })
    expect(b.sent.at(-1)).toMatch(/ENABLE_NOTIFICATIONS$/)
    for (const hours of [0, -1, 169, '2']) {
      expect((await app.request('/api/v1/notifications/pause', json({ hours }))).status, String(hours)).toBe(400)
    }
  })

  it('is for who may command the engines as a whole', async () => {
    const backend = engine('site')
    const store = new Store(':memory:')
    const roles = new RolesConfig({ authorized_for_all_host_commands: ['ops'], authorized_for_system_commands: ['ann'], authorized_for_read_only: ['ann'] })
    for (const devUser of ['ops', 'ann']) {
      const app = buildApp({ backends: [backend], store, events: new Events([]), roles, limiter: new Limiter(), cookieSecure: false, devUser })
      expect(await (await app.request('/api/v1/notifications/pause')).json()).toEqual({ paused: false, may: false })
      expect((await app.request('/api/v1/notifications/pause', json({ hours: 1 }))).status).toBe(403)
      expect((await app.request('/api/v1/notifications/resume', json({}))).status).toBe(403)
    }
    expect(backend.sent).toEqual([])
    expect(store.auditTail(5).some((row) => row.action === 'command refused')).toBe(true)
  })

  it('ends by itself when its time is up, and not before', async () => {
    const backend = engine('site')
    const store = new Store(':memory:')
    let now = 1_800_000_000
    const pause = new Pause(store, [backend], () => now)
    await pause.pause('ops', 3600)
    expect(await pause.state()).toEqual({ paused: true, until: now + 3600 })
    now += 3599
    await pause.tick()
    expect((await pause.state()).paused).toBe(true)
    now += 1
    await pause.tick()
    expect(await pause.state()).toEqual({ paused: false })
    expect(backend.sent).toEqual([`[1800000000] DISABLE_NOTIFICATIONS`, `[1800003600] ENABLE_NOTIFICATIONS`])
    // One that ends by hand is left alone; one switched off at the engine itself has no end to say.
    await pause.pause('ops', undefined)
    now += 999_999
    await pause.tick()
    expect(await pause.state()).toEqual({ paused: true })
    // An engine out of reach is told once, not at every tick.
    await pause.pause('ops', 60)
    backend.command = async () => Promise.reject(new Error('gone'))
    now += 60
    await expect(pause.tick()).rejects.toThrow('site: gone')
    await pause.tick()
  })
})
