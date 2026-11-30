// The key that signs the agent binaries nuthatch serves. An agent
// installed while there is one takes only binaries signed by it (checkd's
// update.rs, `--update-signer`): whoever can change the files in
// `[agents] bin` can no longer change the agents, only someone who may
// press Sign here.
//
// The key is made here (Ed25519, in a self-signed certificate) or a
// certificate and its key are uploaded. Agents check the key alone, not
// who issued the certificate or until when.
//
// Or the keys are kept away from nuthatch (offline): `checkd sign` makes
// a signing key and a recovery key, which their owner keeps in a password
// manager, and nuthatch is given their certificates only. Builds are signed
// where they are made (`SIGNATURES` beside the binaries), and a lost
// signing key is replaced by a handover the recovery key signs (`KEYS`):
// nuthatch takes it, and passes it on to the agents as they ask for updates.

import { X509Certificate, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto'
import { createReadStream, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { binaries, binariesVersion } from './agents.ts'
import { Refused } from './policy.ts'
import type { Store } from './store.ts'

/** What is signed for a binary (checkd's update.rs checks the same). */
export function statement(file: string, sum: string, time: number): string {
  return `checkd-agent update\n${file}\n${sum}\n${time}\n`
}

/** The id agents know a key by: hex SHA-256 of its SubjectPublicKeyInfo. */
export function keyId(key: KeyObject): string {
  return createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex')
}

/** The hash a key signs with; refused for keys agents cannot check. */
function hashOf(key: KeyObject): string | null {
  const details = key.asymmetricKeyDetails ?? {}
  switch (key.asymmetricKeyType) {
    case 'ed25519':
      return null
    case 'ec':
      if (details.namedCurve === 'prime256v1') return 'sha256'
      if (details.namedCurve === 'secp384r1') return 'sha384'
      throw new Refused('an ECDSA key on P-256 or P-384')
    case 'rsa':
      if ((details.modulusLength ?? 0) < 2048 || (details.modulusLength ?? 0) > 8192) throw new Refused('an RSA key of 2048 to 8192 bits')
      return 'sha256'
    default:
      throw new Refused('an Ed25519, ECDSA P-256 or P-384, or RSA key')
  }
}

/** Signs a binary's statement: the signature in hex. */
export function signBinary(keyPem: string, file: string, sum: string, time: number): string {
  const key = createPrivateKey(keyPem)
  return sign(hashOf(key), Buffer.from(statement(file, sum, time)), key).toString('hex')
}

// DER, as far as a self-signed certificate needs (tls.ts makes one too).
export function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  const n = body.length
  const length = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff])
  return Buffer.concat([Buffer.from([tag]), length, body])
}
export const seq = (...parts: Buffer[]) => der(0x30, ...parts)
export const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'))
export function time(at: Date): Buffer {
  const iso = at.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z'
  return at.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(iso.slice(2))) : der(0x18, Buffer.from(iso))
}

/** A certificate's serial number: positive, and in DER's shortest form.
 * A first byte of 0 (with the next under 0x80) is a padding strict
 * parsers refuse ("illegal padding"): one certificate in 512 was. */
export function serialNumber(random: Buffer = randomBytes(16)): Buffer {
  const serial = Buffer.from(random)
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x01
  return serial
}

const ED25519 = '2b6570'

/** A new Ed25519 key in a self-signed certificate, PEM. */
export function selfSigned(name: string, now = new Date()): { cert: string; key: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const serial = serialNumber()
  const subject = seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from(name)))))
  const until = new Date(now)
  until.setUTCFullYear(until.getUTCFullYear() + 30)
  const extensions = der(
    0xa3,
    seq(
      // Not a CA; for signatures only.
      seq(oid('551d13'), der(0x01, Buffer.from([0xff])), der(0x04, seq())),
      seq(oid('551d0f'), der(0x01, Buffer.from([0xff])), der(0x04, der(0x03, Buffer.from([0x07, 0x80])))),
    ),
  )
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    seq(oid(ED25519)),
    subject,
    seq(time(now), time(until)),
    subject,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  )
  const signature = sign(null, tbs, privateKey)
  const cert = seq(tbs, seq(oid(ED25519)), der(0x03, Buffer.from([0]), signature))
  const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n?$/, '\n')}-----END CERTIFICATE-----\n`
  return { cert: pem, key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }
}

/** What begins a handover of keys (checkd's update.rs reads it, and
 * `checkd sign --replace-key` writes it). */
const KEYS_HEAD = 'checkd-agent keys\n'

/** What is signed for a handover: the time, then the keys' certificates. */
export function keysStatement(time: number, certs: string[]): string {
  return `${KEYS_HEAD}${time}\n${certs.map((c) => `${c.trimEnd()}\n`).join('')}`
}

/** A handover to `certs`, signed by `keyPem`. */
export function signHandover(keyPem: string, certs: string[], time: number): string {
  const key = createPrivateKey(keyPem)
  const said = keysStatement(time, certs)
  return `${said}signature ${sign(hashOf(key), Buffer.from(said), key).toString('hex')}\n`
}

/** Every certificate of a PEM text. */
function allCerts(text: string): string[] {
  return [...text.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)].map((m) => `${m[0]}\n`)
}

/** Whether one of the certificates' keys signed `data`. */
function signedBy(certs: string[], data: string, signature: Buffer): boolean {
  return certs.some((cert) => {
    try {
      const key = new X509Certificate(cert).publicKey
      return verify(hashOf(key), Buffer.from(data), key, signature)
    } catch {
      return false
    }
  })
}

/** The keys a handover gives: two, a new signing key and the recovery
 * key of `certs`, which signed it (or the one key there was, which hands
 * over to two); later than `after`, and not later than a day from now.
 * checkd's update.rs reads it the same way. */
export function readHandover(text: string, certs: string[], after: number, now = Date.now()): { at: number; certs: string[] } {
  const cut = text.lastIndexOf('signature ')
  if (!text.startsWith(KEYS_HEAD) || cut < 0) throw new Refused('KEYS is not a handover of keys')
  const said = text.slice(0, cut)
  // Only the newline after it, as the agent reads it.
  const signature = text.slice(cut + 'signature '.length).replace(/\n+$/, '')
  const rest = said.slice(KEYS_HEAD.length)
  const newline = rest.indexOf('\n')
  const time = newline < 0 ? '' : rest.slice(0, newline)
  if (!/^\d{1,15}$/.test(time) || !/^(?:[0-9a-f]{2})+$/.test(signature)) throw new Refused('KEYS is not a handover of keys')
  const at = Number(time)
  const given = allCerts(rest.slice(newline + 1))
  given.forEach(checkCert)
  if (given.length !== 2 || (rest.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length !== 2) throw new Refused('KEYS does not give two keys')
  const by = certs.length >= 2 ? certs[1] : certs[0]
  if (!by || !signedBy([by], said, Buffer.from(signature, 'hex'))) throw new Refused('KEYS is not signed by the recovery key nuthatch has')
  const [newId, keptId] = idsOf(given)
  if (certs.length >= 2 && keptId !== describe(by).id) throw new Refused('KEYS does not keep the recovery key')
  if (idsOf(certs).includes(newId ?? '') || newId === keptId) throw new Refused('KEYS gives no new signing key')
  if (at <= after) throw new Refused('KEYS is no later than the keys nuthatch has')
  if (at > Math.floor(now / 1000) + 86400) throw new Refused('KEYS is from the future')
  return { at, certs: given }
}

/** A certificate whose key agents can check. */
function checkCert(cert: string): void {
  let key: KeyObject
  try {
    key = new X509Certificate(cert).publicKey
  } catch {
    throw new Refused('a certificate cannot be read')
  }
  hashOf(key)
}

/** The first certificate of a PEM text. */
function firstCert(text: string): string {
  const found = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(text)
  if (!found) throw new Refused('a certificate in PEM (-----BEGIN CERTIFICATE-----)')
  return `${found[0]}\n`
}

/** An uploaded certificate and its key, checked: agents can verify what
 * the key signs, and the key is the certificate's. */
export function uploaded(certText: string, keyText: string): { cert: string; key: string } {
  const cert = firstCert(certText)
  let x509: X509Certificate
  try {
    x509 = new X509Certificate(cert)
  } catch {
    throw new Refused('the certificate cannot be read')
  }
  if (/-----BEGIN (ENCRYPTED PRIVATE KEY|[A-Z ]+-----\s*Proc-Type: 4,ENCRYPTED)/.test(keyText)) throw new Refused('the key has a passphrase; upload it without')
  let key: KeyObject
  try {
    key = createPrivateKey(keyText)
  } catch {
    throw new Refused('the private key cannot be read (PEM)')
  }
  hashOf(key)
  if (keyId(createPublicKey(key)) !== keyId(x509.publicKey)) throw new Refused('the key is not the certificate’s')
  return { cert, key: key.export({ type: 'pkcs8', format: 'pem' }).toString() }
}

/** The key as the Config page shows it. */
export interface SignerInfo {
  subject: string
  algorithm: string
  /** Hex SHA-256 of the public key, as agents know it. */
  id: string
  /** The certificate's dates (ms); agents do not check them. */
  until: number
  self_signed: boolean
}

export function describe(certPem: string): SignerInfo {
  const x509 = new X509Certificate(certPem)
  const key = x509.publicKey
  const details = key.asymmetricKeyDetails ?? {}
  const algorithm =
    key.asymmetricKeyType === 'ec'
      ? `ECDSA ${details.namedCurve === 'secp384r1' ? 'P-384' : 'P-256'}`
      : key.asymmetricKeyType === 'rsa'
        ? `RSA ${details.modulusLength ?? ''}`.trim()
        : 'Ed25519'
  const cn = /(?:^|\n)CN=([^\n]+)/.exec(x509.subject)?.[1] ?? x509.subject.replace(/\n/g, ', ')
  return { subject: cn, algorithm, id: keyId(key), until: Date.parse(x509.validTo), self_signed: x509.subject === x509.issuer && x509.verify(key) }
}

/** What the Config page is told of signing (packages/api's AgentSigning). */
export interface AgentSigningState {
  mode?: 'here' | 'offline'
  signer?: SignerInfo
  signers?: SignerInfo[]
  keys_at?: number
  signed?: { at: number; version?: string }
  current: boolean
  unsigned: string[]
}

/** The signatures of the binaries, as signed together at one time. */
export interface Signed {
  /** Seconds since 1970; each signing later than the one before. */
  at: number
  version?: string
  files: Record<string, { sum: string; signature: string }>
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

const KEY = 'agent-signing'
const SIGNED = 'agent-signatures'
const OFFLINE = 'agent-signing-offline'
const UNSIGNED = 'agent-unsigned'

/** Keys kept away from nuthatch: their certificates, when they were
 * handed over to (0 when given), and the handovers taken, to pass on to
 * agents that pin keys from before (`from` and `to` are key ids). */
interface Offline {
  certs: string[]
  at: number
  handovers: { text: string; from: string[]; to: string[] }[]
}

/** A binary's signature: by its SHA-256, at a time. */
export interface SignatureOf {
  sum: string
  time: number
  signature: string
}

const idsOf = (certs: string[]) => certs.map((c) => describe(c).id)

/** The key and the signatures, kept in the store. */
export class AgentSigning {
  private readonly store: Store
  private cache?: { seen: string; signatures: Map<string, SignatureOf> }
  constructor(store: Store) {
    this.store = store
  }

  private read<T>(key: string): T | undefined {
    const text = this.store.pref('', key)
    if (!text) return undefined
    try {
      return JSON.parse(text) as T
    } catch {
      return undefined
    }
  }

  offline(): Offline | undefined {
    const found = this.read<Offline>(OFFLINE)
    return found && Array.isArray(found.certs) && found.certs.length > 0 ? { certs: found.certs, at: Number(found.at) || 0, handovers: Array.isArray(found.handovers) ? found.handovers : [] } : undefined
  }

  /** How binaries are signed: by a key kept here, by keys kept away, or not. */
  mode(): 'here' | 'offline' | undefined {
    return this.offline() ? 'offline' : this.key() ? 'here' : undefined
  }

  /** The ids of the keys agents installed now take. */
  ids(): string[] {
    const offline = this.offline()
    if (offline) return idsOf(offline.certs)
    const id = this.id()
    return id ? [id] : []
  }

  /** The certificates agents installed now are given, as one PEM text,
   * with when they were handed over to: no handover before is taken. */
  certs(): string | undefined {
    const offline = this.offline()
    if (offline) return `${offline.at > 0 ? `checkd-agent keys at ${offline.at}\n` : ''}${offline.certs.join('')}`
    return this.key()?.cert
  }

  /** Keys kept away from nuthatch: the certificates of the signing key and
   * of the recovery key, which alone hands over. A key kept here is handed
   * over to them, so that its agents take them, and then removed. `null`:
   * none any more. */
  setOffline(given: { signing: string; recovery: string } | null, now = Date.now()): void {
    if (given === null) {
      this.store.setPref('', OFFLINE, '')
      return
    }
    const signing = allCerts(given.signing)
    const recovery = allCerts(given.recovery)
    if (signing.length !== 1 || recovery.length !== 1) throw new Refused('one certificate for each key')
    const certs = [signing[0] ?? '', recovery[0] ?? '']
    certs.forEach(checkCert)
    const ids = idsOf(certs)
    if (ids[0] === ids[1]) throw new Refused('two certificates of two keys')
    // checkd sign names them: the one that may hand over is not put in the place of the one that may not.
    const [signingName, recoveryName] = certs.map((c) => describe(c).subject)
    if (signingName === 'checkd agent recovery key' || recoveryName === 'checkd agent signing key') throw new Refused('the signing key’s and the recovery key’s certificates are the other way round')
    const held = this.key()
    const at = Math.max(Math.floor(now / 1000), (this.signed()?.at ?? 0) + 1)
    const handovers = held ? [{ text: signHandover(held.key, certs, at), from: [describe(held.cert).id], to: ids }] : []
    this.store.setPref('', OFFLINE, JSON.stringify({ certs, at: held ? at : 0, handovers } satisfies Offline))
    if (held) {
      this.setKey(null)
      this.store.checkpoint()
    }
  }

  /** Takes the handover in `dir/KEYS` when it is new: what it changed, or
   * why it was refused (said once for each text). */
  takeKeys(dir: string): { at: number; ids: string[] } | { refused: string } | undefined {
    const offline = this.offline()
    if (!offline) return undefined
    let text: string
    try {
      if (statSync(join(dir, 'KEYS')).size > 65536) return undefined
      text = readFileSync(join(dir, 'KEYS'), 'utf8')
    } catch {
      return undefined
    }
    if (offline.handovers.some((h) => h.text === text) || this.store.pref('', `${OFFLINE}.refused`) === text) return undefined
    try {
      const next = readHandover(text, offline.certs, offline.at)
      const to = idsOf(next.certs)
      // A key handed over from before is not taken back: agents past it would not follow.
      const before = new Set(offline.handovers.flatMap((h) => [...h.from, ...h.to]))
      if (before.has(to[0] ?? '')) throw new Refused('KEYS hands back to a key handed over from before')
      const kept: Offline = { certs: next.certs, at: next.at, handovers: [...offline.handovers, { text, from: idsOf(offline.certs), to }] }
      this.store.setPref('', OFFLINE, JSON.stringify(kept))
      return { at: next.at, ids: to }
    } catch (err) {
      this.store.setPref('', `${OFFLINE}.refused`, text)
      return { refused: err instanceof Error ? err.message : String(err) }
    }
  }

  /** The handover to give an agent that takes the keys `ids`: the one
   * that leads on from exactly those. */
  handoverFor(ids: string[]): { text: string; to: string[] } | undefined {
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id))
    const found = this.offline()?.handovers.find((h) => same(h.from, ids))
    return found ? { text: found.text, to: found.to } : undefined
  }

  key(): { cert: string; key: string } | undefined {
    const found = this.read<{ cert?: unknown; key?: unknown }>(KEY)
    return typeof found?.cert === 'string' && typeof found.key === 'string' ? { cert: found.cert, key: found.key } : undefined
  }

  /** The id of the key, as agents send it. */
  id(): string | undefined {
    const held = this.key()
    return held ? describe(held.cert).id : undefined
  }

  /** A new key, made or uploaded: signatures by the one before are gone,
   * and binaries are to be signed again. */
  setKey(held: { cert: string; key: string } | null): void {
    if (held) this.store.setPref('', KEY, JSON.stringify(held))
    else this.store.setPref('', KEY, '')
    const before = this.signed()
    // Kept: the time, so that the next signing is later still.
    this.store.setPref('', SIGNED, before ? JSON.stringify({ at: before.at, files: {} }) : '')
  }

  signed(): Signed | undefined {
    const found = this.read<Signed>(SIGNED)
    return found && typeof found.at === 'number' && found.files && typeof found.files === 'object' ? found : undefined
  }

  /** Signs every binary in `dir`, each by its SHA-256 as read now, which
   * must be the one SHA256SUMS gives. */
  async sign(dir: string, now = Date.now()): Promise<Signed> {
    const held = this.key()
    if (!held) throw new Refused('no signing key')
    const sums = binaries(dir)
    if (sums.size === 0) throw new Refused(`no agent binaries in ${dir}`)
    const before = this.signed()
    const at = Math.max(Math.floor(now / 1000), (before?.at ?? 0) + 1)
    const files: Signed['files'] = {}
    for (const [file, sum] of sums) {
      if ((await sha256(join(dir, file))) !== sum) throw new Refused(`${file} does not match SHA256SUMS`)
      files[file] = { sum, signature: signBinary(held.key, file, sum, at) }
    }
    const version = binariesVersion(dir)
    const signed: Signed = { at, ...(version ? { version } : {}), files }
    this.store.setPref('', SIGNED, JSON.stringify(signed))
    return signed
  }

  /** The signatures there are: made here, or made away from nuthatch
   * (`dir/SIGNATURES`), those by a key it has. */
  private signatures(dir: string): Map<string, SignatureOf> {
    const out = new Map<string, SignatureOf>()
    const offline = this.offline()
    if (!offline) {
      const signed = this.signed()
      for (const [file, s] of Object.entries(signed?.files ?? {})) if (signed) out.set(file, { sum: s.sum, time: signed.at, signature: s.signature })
      return out
    }
    let text = ''
    try {
      if (statSync(join(dir, 'SIGNATURES')).size <= 65536) text = readFileSync(join(dir, 'SIGNATURES'), 'utf8')
    } catch {
      return out
    }
    // Checked once for each text and keys, not at each request.
    const seen = createHash('sha256').update(`${dir}\n${offline.certs.join('')}\n${text}`).digest('hex')
    if (this.cache?.seen === seen) return this.cache.signatures
    for (const line of text.split('\n')) {
      const [file, sum, time, signature, extra] = line.trim().split(/\s+/)
      if (!file || !sum || !time || !signature || extra !== undefined || !/^\d+$/.test(time) || !/^[0-9a-f]+$/.test(signature)) continue
      if (signedBy(offline.certs, statement(file, sum, Number(time)), Buffer.from(signature, 'hex'))) out.set(file, { sum, time: Number(time), signature })
    }
    this.cache = { seen, signatures: out }
    return out
  }

  /** The binaries served as signed: those whose SHA-256 is signed. */
  signedSums(dir: string): Map<string, SignatureOf> {
    const signatures = this.signatures(dir)
    const out = new Map<string, SignatureOf>()
    for (const [file, sum] of binaries(dir)) {
      const found = signatures.get(file)
      if (found && found.sum === sum) out.set(file, found)
    }
    return out
  }

  /** Since when the binaries served are not all signed (ms), and whether
   * that was told; nothing while they are, or there is no signing. */
  unsignedSince(dir: string, now = Date.now()): { since: number; told: boolean } | undefined {
    if (!this.mode()) return undefined
    const sums = binaries(dir)
    const signed = this.signedSums(dir)
    if (sums.size === 0 || signed.size === sums.size) {
      if (this.store.pref('', UNSIGNED)) this.store.setPref('', UNSIGNED, '')
      return undefined
    }
    const build = [...sums].map(([file, sum]) => `${file}:${sum}`).sort().join(' ')
    const kept = this.read<{ build: string; since: number; told: boolean }>(UNSIGNED)
    if (kept?.build === build) return { since: kept.since, told: kept.told === true }
    this.store.setPref('', UNSIGNED, JSON.stringify({ build, since: now, told: false }))
    return { since: now, told: false }
  }

  /** That the binaries not signed were told of. */
  toldUnsigned(): void {
    const kept = this.read<{ build: string; since: number; told: boolean }>(UNSIGNED)
    if (kept) this.store.setPref('', UNSIGNED, JSON.stringify({ ...kept, told: true }))
  }

  /** For the Config page. */
  state(dir: string): AgentSigningState {
    const mode = this.mode()
    if (!mode) return { current: false, unsigned: [] }
    const sums = binaries(dir)
    const signed = this.signedSums(dir)
    const unsigned = [...sums.keys()].filter((file) => !signed.has(file))
    const current = unsigned.length === 0 && sums.size > 0
    const offline = this.offline()
    if (offline) {
      const at = Math.max(0, ...[...signed.values()].map((s) => s.time))
      const version = binariesVersion(dir)
      return {
        mode,
        signers: offline.certs.map(describe),
        ...(offline.at > 0 ? { keys_at: offline.at * 1000 } : {}),
        ...(signed.size > 0 ? { signed: { at: at * 1000, ...(current && version ? { version } : {}) } } : {}),
        current,
        unsigned,
      }
    }
    const held = this.key()
    const kept = this.signed()
    return {
      mode,
      ...(held ? { signer: describe(held.cert) } : {}),
      ...(kept && Object.keys(kept.files).length > 0 ? { signed: { at: kept.at * 1000, ...(kept.version ? { version: kept.version } : {}) } } : {}),
      current,
      unsigned,
    }
  }
}
