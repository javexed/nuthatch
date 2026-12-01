import { X509Certificate } from 'node:crypto'
import { mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:tls'
import { describe, expect, it } from 'vitest'
import { serialNumber } from './signing.ts'
import { fingerprint, keptSelfSigned, machineNames, selfSignedTls } from './tls.ts'

describe('a self-signed certificate for nuthatch’s own HTTPS', () => {
  it('is ECDSA P-256, for TLS servers, names the machine, and lasts 825 days', () => {
    const now = new Date('2026-11-30T12:00:00Z')
    const { cert } = selfSignedTls(['nuthatch.lan', 'localhost', '192.0.2.7', '::1', 'fd00::1:2'], now)
    const x509 = new X509Certificate(cert)
    expect(x509.publicKey.asymmetricKeyType).toBe('ec')
    expect(x509.publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1')
    expect(x509.verify(x509.publicKey)).toBe(true)
    expect(x509.subject).toBe('CN=nuthatch nuthatch.lan')
    expect(x509.subjectAltName).toBe('DNS:nuthatch.lan, DNS:localhost, IP Address:192.0.2.7, IP Address:0:0:0:0:0:0:0:1, IP Address:FD00:0:0:0:0:0:1:2')
    expect(x509.keyUsage).toEqual(['1.3.6.1.5.5.7.3.1'])
    expect(x509.ca).toBe(false)
    expect(Date.parse(x509.validTo) - now.getTime()).toBe(825 * 86400_000)
    expect(fingerprint(cert)).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
  })

  it('serves TLS, as a browser would see it', async () => {
    const made = selfSignedTls(['localhost', '127.0.0.1'])
    const server = createServer({ cert: made.cert, key: made.key }, (_q, a) => a.end('ok'))
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const port = (server.address() as { port: number }).port
    const peer = await new Promise<{ fingerprint256: string; authorized: boolean }>((done, fail) => {
      const socket = connect({ host: '127.0.0.1', port, servername: 'localhost', ca: made.cert }, () => {
        done({ fingerprint256: socket.getPeerCertificate().fingerprint256, authorized: socket.authorized })
        socket.end()
      })
      socket.on('error', fail)
    })
    server.close()
    // Trusted once accepted, by its own certificate.
    expect(peer).toEqual({ fingerprint256: fingerprint(made.cert), authorized: true })
  })

  it('is kept, and made again only when it nears its end or lacks a name it must have', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuthatch-tls-'))
    const now = new Date('2026-11-30T12:00:00Z')
    const first = keptSelfSigned(join(dir, 'tls'), ['localhost', 'box', '192.0.2.7'], ['localhost', 'box'], now)
    expect(first.made).toBe(true)
    expect(statSync(join(dir, 'tls', 'self-signed.key')).mode & 0o777).toBe(0o600)
    // An address that changed (DHCP) is no reason to make it again.
    expect(keptSelfSigned(join(dir, 'tls'), ['localhost', 'box', '192.0.2.99'], ['localhost', 'box'], now)).toMatchObject({ made: false, cert: first.cert })
    // A name it must have, missing: made again, with it.
    const renamed = keptSelfSigned(join(dir, 'tls'), ['localhost', 'box', 'nuthatch.lan'], ['localhost', 'box', 'nuthatch.lan'], now)
    expect(renamed.made).toBe(true)
    expect(new X509Certificate(renamed.cert).subjectAltName).toContain('DNS:nuthatch.lan')
    // Thirty days before its end: made again.
    const late = new Date(now.getTime() + 800 * 86400_000)
    expect(keptSelfSigned(join(dir, 'tls'), ['localhost', 'box'], ['localhost', 'box'], late).made).toBe(true)
    // An IPv6 address or capitals in what it must have: still the same one.
    const v6 = keptSelfSigned(join(dir, 'v6'), ['localhost', 'Box', 'fd00::1'], ['localhost', 'Box', 'fd00::1', ''], now)
    expect(keptSelfSigned(join(dir, 'v6'), ['localhost', 'box', 'fd00::1'], ['localhost', 'box', 'FD00:0:0:0:0:0:0:1'], now)).toMatchObject({ made: false, cert: v6.cert })
    // A key from another writing (one cut short): made again, not served.
    writeFileSync(join(dir, 'v6', 'self-signed.key'), selfSignedTls(['x']).key)
    expect(keptSelfSigned(join(dir, 'v6'), ['localhost'], ['localhost'], now).made).toBe(true)
    // Unreadable: made again.
    writeFileSync(join(dir, 'tls', 'self-signed.crt'), 'not a certificate')
    expect(keptSelfSigned(join(dir, 'tls'), ['localhost'], ['localhost'], now).made).toBe(true)
  })

  it('has a serial in DER\'s shortest form, whatever the random bytes', () => {
    for (const first of [0x00, 0x01, 0x7f, 0x80, 0xff]) {
      const serial = serialNumber(Buffer.from([first, 0x05, ...Array(14).fill(0)]))
      expect(serial[0]).toBeGreaterThan(0)
      expect(serial[0]).toBeLessThan(0x80)
    }
  })

  it('names this machine', () => {
    const names = machineNames(['nuthatch.lan'])
    expect(names).toContain('localhost')
    expect(names).toContain('nuthatch.lan')
    expect(names).toContain('127.0.0.1')
  })
})
