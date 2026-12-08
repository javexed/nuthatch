// Who is asking: passwords from an htpasswd file, as Thruk sites usually
// have one, and a limit on failed logins.
//
// Hashes read: bcrypt (`htpasswd -B`), SHA-crypt (`$5$`, `$6$`) and
// Apache's MD5 form (`$apr1$`, htpasswd's default). Plain crypt(3) and
// `{SHA}` lines are not: such a user cannot log in, and is named in a
// warning at start.

import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import bcrypt from 'bcryptjs'
import * as unixcrypt from 'unixcrypt'

function readable(hash: string): boolean {
  return ['$2a$', '$2b$', '$2y$', '$5$', '$6$', '$apr1$'].some((prefix) => hash.startsWith(prefix))
}

function read(path: string): { users: Map<string, string>; warnings: string[] } {
  const users = new Map<string, string>()
  const warnings: string[] = []
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim()
    const at = line.indexOf(':')
    if (line === '' || line.startsWith('#') || at < 0) continue
    const user = line.slice(0, at)
    const hash = line.slice(at + 1)
    if (!readable(hash)) {
      warnings.push(`${path}: the password of '${user}' is in a form nuthatch does not read; set it again with htpasswd -B`)
    }
    users.set(user, hash)
  }
  return { users, warnings }
}

const md5 = (...parts: Buffer[]): Buffer => {
  const h = createHash('md5')
  for (const part of parts) h.update(part)
  return h.digest()
}

/**
 * Apache's MD5 password hash, `$apr1$<salt>$<hash>`: the MD5-crypt scheme
 * with its own marker, as its documentation describes it.
 */
export function apr1(password: string, saltText: string): string {
  const pw = Buffer.from(password, 'utf8')
  const salt = Buffer.from(saltText, 'utf8').subarray(0, 8)
  const alternate = md5(pw, salt, pw)
  const parts: Buffer[] = [pw, Buffer.from('$apr1$'), salt]
  for (let left = pw.length; left > 0; left -= 16) parts.push(alternate.subarray(0, Math.min(left, 16)))
  for (let bits = pw.length; bits !== 0; bits >>= 1) parts.push(bits & 1 ? Buffer.from([0]) : pw.subarray(0, 1))
  let last = md5(...parts)
  for (let round = 0; round < 1000; round++) {
    const mix: Buffer[] = [round & 1 ? pw : last]
    if (round % 3 !== 0) mix.push(salt)
    if (round % 7 !== 0) mix.push(pw)
    mix.push(round & 1 ? last : pw)
    last = md5(...mix)
  }
  const alphabet = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
  let out = ''
  const put = (value: number, count: number) => {
    for (let i = 0; i < count; i++) {
      out += alphabet[value & 0x3f]
      value >>>= 6
    }
  }
  const f = (i: number) => last[i] ?? 0
  put((f(0) << 16) | (f(6) << 8) | f(12), 4)
  put((f(1) << 16) | (f(7) << 8) | f(13), 4)
  put((f(2) << 16) | (f(8) << 8) | f(14), 4)
  put((f(3) << 16) | (f(9) << 8) | f(15), 4)
  put((f(4) << 16) | (f(10) << 8) | f(5), 4)
  put(f(11), 2)
  return out
}

/** Compares without telling how much matched. */
function same(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export async function verify(password: string, hash: string): Promise<boolean> {
  if (hash.startsWith('$apr1$')) {
    const [salt, wanted] = hash.slice(6).split('$')
    return salt !== undefined && wanted !== undefined && same(apr1(password, salt), wanted)
  }
  if (hash.startsWith('$2')) return bcrypt.compare(password, hash)
  if (hash.startsWith('$5$') || hash.startsWith('$6$')) {
    try {
      return unixcrypt.verify(password, hash)
    } catch {
      return false
    }
  }
  return false
}

/**
 * A hash nobody's password gives, checked for a user that does not exist,
 * so that an unknown name takes as long as a wrong password.
 */
const NOBODY = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8rQyqHq6Tz9lFz8rXkQGZsVv9ZQ7mG'

export class Htpasswd {
  private users: Map<string, string>
  private readAt: number
  readonly warnings: string[]
  private readonly path: string

  constructor(path: string) {
    this.path = path
    const { users, warnings } = read(path)
    this.users = users
    this.warnings = warnings
    this.readAt = statSync(path).mtimeMs
  }

  /** Whether the password is the user's. */
  async check(user: string, password: string): Promise<boolean> {
    // The file is read again when it changed.
    try {
      const modified = statSync(this.path).mtimeMs
      if (modified !== this.readAt) {
        this.users = read(this.path).users
        this.readAt = modified
      }
    } catch {
      // Gone for a moment while it is rewritten: the last reading stands.
    }
    const hash = this.users.get(user)
    if (hash === undefined) {
      await verify(password, NOBODY)
      return false
    }
    return verify(password, hash)
  }
}

const WINDOW = 300_000
const ALLOWED = 5

/**
 * Failed logins, per user name and per address: five in five minutes,
 * then that name or address waits.
 */
export class Limiter {
  private readonly failures = new Map<string, number[]>()
  private readonly clock: () => number

  constructor(clock: () => number = Date.now) {
    this.clock = clock
  }

  blocked(keys: string[]): boolean {
    const since = this.clock() - WINDOW
    for (const [key, times] of this.failures) {
      const recent = times.filter((t) => t > since)
      if (recent.length === 0) this.failures.delete(key)
      else this.failures.set(key, recent)
    }
    return keys.some((key) => (this.failures.get(key)?.length ?? 0) >= ALLOWED)
  }

  failed(keys: string[]): void {
    for (const key of keys) this.failures.set(key, [...(this.failures.get(key) ?? []), this.clock()])
  }

  succeeded(userKey: string): void {
    this.failures.delete(userKey)
  }
}

/**
 * The [tailscale] table of the config: `users`, tailnet logins and the
 * users they are here. Logins are compared without case.
 */
export function tailnetUsers(table: unknown): Map<string, string> {
  if (typeof table !== 'object' || table === null || Array.isArray(table)) throw new Error('[tailscale] is a table')
  const { users, ...rest } = table as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length > 0) throw new Error(`[tailscale] has no setting ${unknown.join(', ')}`)
  if (typeof users !== 'object' || users === null || Array.isArray(users)) {
    throw new Error('[tailscale] users is a table of tailnet logins and user names, such as { "ann@example.test" = "ann" }')
  }
  const out = new Map<string, string>()
  for (const [login, user] of Object.entries(users as Record<string, unknown>)) {
    // eslint-disable-next-line no-control-regex
    if (login.trim() === '' || /[\s\u0000-\u001f]/.test(login)) throw new Error(`[tailscale] users: '${login}' is no tailnet login`)
    // As a user's name is checked elsewhere (app.ts, userName).
    // eslint-disable-next-line no-control-regex
    if (typeof user !== 'string' || user === '' || user.length > 128 || /[\u0000-\u001f\u007f;]/.test(user) || user.trim() !== user) {
      throw new Error(`[tailscale] users: the user of ${login} is a user's name`)
    }
    out.set(login.trim().toLowerCase(), user)
  }
  return out
}

/**
 * A proxy on this machine that signs users in itself (Authentik's forward
 * auth behind Caddy, for one) and names the user in a header. Anything on
 * the machine could send such a header, so the proxy also sends a secret
 * that only it and nuthatch hold; nuthatch keeps the secret's hash.
 */
export interface ProxyLogin {
  /** Who signs users in, as the pages say it: "Signed in by Authentik". */
  name: string
  /** The header that names the user (lower case). */
  userHeader: string
  /** The header with the secret (lower case). */
  secretHeader: string
  secretHash: Buffer
}

// Headers nuthatch reads for something else: a proxy's may not be one of them.
const OWN_HEADERS = ['authorization', 'cookie', 'host', 'tailscale-user-login', 'x-nuthatch-user', 'x-nuthatch-csrf', 'x-forwarded-for']
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/

function sha256(text: string): Buffer {
  return createHash('sha256').update(text).digest()
}

/**
 * The [proxy_login] table of the config: `name`, `user_header`,
 * `secret_file`, and `secret_header` (X-Nuthatch-Proxy-Auth unless
 * given). `readSecret` reads the secret file.
 */
export function proxyLogin(table: unknown, readSecret: (file: string) => string): ProxyLogin {
  if (typeof table !== 'object' || table === null || Array.isArray(table)) throw new Error('[proxy_login] is a table')
  const { name, user_header: userHeader, secret_header: secretHeader = 'X-Nuthatch-Proxy-Auth', secret_file: secretFile, ...rest } = table as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length > 0) throw new Error(`[proxy_login] has no setting ${unknown.join(', ')}`)
  // eslint-disable-next-line no-control-regex
  if (typeof name !== 'string' || name.trim() === '' || name.length > 32 || /[\u0000-\u001f\u007f<>]/.test(name)) {
    throw new Error('[proxy_login] name is who signs users in, such as "Authentik"')
  }
  for (const [key, value] of [['user_header', userHeader], ['secret_header', secretHeader]] as const) {
    if (typeof value !== 'string' || !HEADER_NAME.test(value)) throw new Error(`[proxy_login] ${key} is a header's name`)
    if (OWN_HEADERS.includes(value.toLowerCase())) throw new Error(`[proxy_login] ${key}: nuthatch reads ${value} for something else`)
  }
  if ((userHeader as string).toLowerCase() === (secretHeader as string).toLowerCase()) throw new Error('[proxy_login] user_header and secret_header are two headers')
  if (typeof secretFile !== 'string' || secretFile === '') throw new Error('[proxy_login] secret_file is the file that holds the secret the proxy sends')
  const secret = readSecret(secretFile).trim()
  if (secret.length < 32 || /\s/.test(secret)) throw new Error(`[proxy_login] ${secretFile}: a secret is one word of at least 32 letters`)
  return { name: name.trim(), userHeader: (userHeader as string).toLowerCase(), secretHeader: (secretHeader as string).toLowerCase(), secretHash: sha256(secret) }
}

/** The user the proxy names, when the request carries the proxy's secret; else undefined. */
export function proxiedUser(login: ProxyLogin, header: (name: string) => string | undefined): string | undefined {
  const secret = header(login.secretHeader)
  if (secret === undefined || !timingSafeEqual(sha256(secret.trim()), login.secretHash)) return undefined
  return header(login.userHeader)?.trim() || undefined
}
