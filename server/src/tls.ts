// HTTPS of nuthatch's own ([tls]): a certificate and key given, or one
// it makes and keeps itself (self_signed), for a site without a proxy or
// Tailscale in front. A browser warns of a self-signed certificate once;
// the fingerprint nuthatch prints at its start says which to accept.
//
// The certificate made here is ECDSA P-256, as browsers take for TLS
// (not Ed25519), names this machine (its host name, localhost, and its
// addresses) and lasts 825 days, the most Apple's systems take. It is made
// again 30 days before its end, or when a name it must have (the host
// name, those configured) is missing: not for an address that came or
// went (DHCP, a VPN), which would have browsers warn anew each time.

import { X509Certificate, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { der, oid, seq, time } from './signing.ts'

const DAYS = 825
const RENEW_DAYS = 30
const ECDSA_SHA256 = '2a8648ce3d040302'

/** This machine's names and addresses, as a certificate for it names them. */
export function machineNames(extra: string[] = []): string[] {
  const out = new Set<string>(['localhost', hostname(), ...extra])
  for (const list of Object.values(networkInterfaces())) {
    for (const each of list ?? []) {
      // Not fe80:: and the like, which a browser does not reach by name.
      if (each.family === 'IPv6' && each.address.toLowerCase().startsWith('fe80')) continue
      out.add(each.address)
    }
  }
  return [...out].filter(Boolean)
}

function ipBytes(address: string): Buffer {
  if (isIP(address) === 4) return Buffer.from(address.split('.').map(Number))
  // IPv6, written out in full first.
  const [head = '', tail = ''] = address.split('::')
  const parts = (s: string) => (s ? s.split(':') : [])
  const left = parts(head)
  const right = parts(tail)
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  return Buffer.from(groups.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 0xff]))
}

/** A new self-signed certificate for `names` (host names and addresses), PEM. */
export function selfSignedTls(names: string[], now = new Date()): { cert: string; key: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const serial = randomBytes(16)
  serial[0] = (serial[0] ?? 0) & 0x7f
  const first = names.find((n) => isIP(n) === 0) ?? names[0] ?? 'nuthatch'
  const subject = seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from(`nuthatch ${first}`)))))
  const until = new Date(now.getTime() + DAYS * 86400_000)
  const alt = names.map((n) => (isIP(n) ? der(0x87, ipBytes(n)) : der(0x82, Buffer.from(n))))
  const extensions = der(
    0xa3,
    seq(
      // Not a CA; a server's key, for TLS.
      seq(oid('551d13'), der(0x01, Buffer.from([0xff])), der(0x04, seq())),
      seq(oid('551d0f'), der(0x01, Buffer.from([0xff])), der(0x04, der(0x03, Buffer.from([0x07, 0x80])))),
      seq(oid('551d25'), der(0x04, seq(oid('2b06010505070301')))),
      seq(oid('551d11'), der(0x04, seq(...alt))),
    ),
  )
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    seq(oid(ECDSA_SHA256)),
    subject,
    seq(time(now), time(until)),
    subject,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  )
  const signature = sign('sha256', tbs, privateKey)
  const cert = seq(tbs, seq(oid(ECDSA_SHA256)), der(0x03, Buffer.from([0]), signature))
  const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n?$/, '\n')}-----END CERTIFICATE-----\n`
  return { cert: pem, key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }
}

/** The SHA-256 fingerprint a browser shows, AA:BB:... */
export function fingerprint(certPem: string): string {
  return new X509Certificate(certPem).fingerprint256
}

/** A name as compared: an address by its bytes (Node writes IPv6 out in
 * full, in capitals), a host name in small letters. */
function same(name: string): string {
  return isIP(name) ? `ip:${ipBytes(name).toString('hex')}` : `dns:${name.toLowerCase()}`
}

/** The names a certificate is for, as compared. */
function namesOf(x509: X509Certificate): Set<string> {
  return new Set(
    (x509.subjectAltName ?? '')
      .split(', ')
      .map((entry) => entry.replace(/^(DNS|IP Address):/, ''))
      .filter(Boolean)
      .map(same),
  )
}

/** Whether a key is the certificate's. */
function matches(cert: X509Certificate, keyPem: string): boolean {
  const spki = (k: ReturnType<typeof createPublicKey>) => k.export({ type: 'spki', format: 'der' })
  return spki(createPublicKey(createPrivateKey(keyPem))).equals(spki(cert.publicKey))
}

/** A file written whole or not at all: to a temporary name, then moved. */
function writeWhole(file: string, text: string, mode: number): void {
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, text, { mode })
  renameSync(temporary, file)
}

/**
 * The self-signed certificate kept in `dir`: the one there while it names
 * every one of `required` and has more than 30 days left, else a new one
 * for `names`. `made` says whether it is new.
 */
export function keptSelfSigned(dir: string, names: string[], required: string[] = names, now = new Date()): { cert: string; key: string; made: boolean } {
  const certFile = join(dir, 'self-signed.crt')
  const keyFile = join(dir, 'self-signed.key')
  if (existsSync(certFile) && existsSync(keyFile)) {
    try {
      const cert = readFileSync(certFile, 'utf8')
      const key = readFileSync(keyFile, 'utf8')
      const x509 = new X509Certificate(cert)
      const left = Date.parse(x509.validTo) - now.getTime()
      const has = namesOf(x509)
      // A key and certificate of two writings (one cut short) are made again.
      if (left > RENEW_DAYS * 86400_000 && required.filter(Boolean).every((n) => has.has(same(n))) && matches(x509, key)) return { cert, key, made: false }
    } catch {
      // Unreadable: made again.
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const made = selfSignedTls(names.filter(Boolean), now)
  writeWhole(keyFile, made.key, 0o600)
  writeWhole(certFile, made.cert, 0o644)
  return { ...made, made: true }
}

/** A short id for a certificate, to tell whether it changed. */
export function certId(certPem: string): string {
  return createHash('sha256').update(certPem).digest('hex')
}
