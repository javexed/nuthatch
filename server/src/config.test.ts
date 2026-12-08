import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { connect } from 'node:tls'
import { describe, expect, it } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'nuthatch-config-'))
writeFileSync(join(dir, 'peer.key'), 'k'.repeat(40))

/** What nuthatch says of a config file it refuses: its first line. */
function refused(body: string): string {
  const file = join(dir, 'nuthatch.toml')
  writeFileSync(file, `listen = "127.0.0.1:0"\ndev_user = "admin"\nstore = "${join(dir, 'store.sqlite')}"\n${body}`)
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'main.ts'), file], { encoding: 'utf8', timeout: 15000 })
  expect(run.status, run.stderr).toBe(2)
  return run.stderr.trim().split('\n').at(-1) ?? ''
}

const backend = '[[backend]]\nname = "site"\nlivestatus = "unix:/nowhere/live"\n'

describe('a mistyped config file', () => {
  it('is refused, not read as if the setting were not there', () => {
    expect(refused(`${backend}[[peer]]\nname = "central"\nkey_file = "${join(dir, 'peer.key')}"\nreadonly = true\n`)).toMatch(/\[\[peer\]\] has no setting 'readonly'.*read_only/)
    expect(refused(`${backend}[[peer]]\nname = "central"\nkey_file = "${join(dir, 'peer.key')}"\nread_only = "true"\n`)).toMatch(/read_only is true or false, without quotes/)
    expect(refused('[[backend]]\nname = "site"\nlivestatus = "unix:/nowhere/live"\nhttp_ur = "http://127.0.0.1:6559"\n')).toMatch(/has no setting 'http_ur'/)
    expect(refused(`${backend}[backend.config]\ndir = "/x"\nmain = "/x/naemon.cfg"\nverify = ["naemon", "-v", "{main}"]\nrelaod = ["true"]\n`)).toMatch(/config has no setting 'relaod'/)
    expect(refused(`${backend}[backend.agents]\ndir = "/x"\nca = "/x/ca.crt"\nengine = ":4730"\nservername = "x"\n`)).toMatch(/agents has no setting 'servername'/)
    expect(refused('[[backend]]\nname = "far"\nnuthatch = "https://far.example.test"\nkey_file = "/x"\nlivestatus = "unix:/x"\n')).toMatch(/backend far has no setting 'livestatus'/)
    expect(refused(`behind_proxy = "yes"\n${backend}`)).toMatch(/behind_proxy is true or false/)
    expect(refused(`${backend}[graphs]\nday = 3\n`)).toMatch(/\[graphs\] has no setting 'day'/)
    expect(refused(`${backend}[agents]\nbin = "/x"\nupdate = "always"\n`)).toMatch(/update is "auto" or "off"/)
    expect(refused(`${backend}[tls]\nself_signed = true\ncert = "/x"\nkey = "/y"\n`)).toMatch(/self_signed = true, or cert and key, not both/)
    expect(refused(`${backend}[tls]\ncert = "/x"\n`)).toMatch(/cert and key/)
    expect(refused(`${backend}[tls]\nself_signed = "yes"\n`)).toMatch(/self_signed is true or false/)
    expect(refused(`${backend}[tls]\nself_signd = true\n`)).toMatch(/\[tls\] has no setting 'self_signd'/)
    expect(refused(`${backend}[tls]\ncert = "/x"\nkey = "/y"\nnames = ["a"]\n`)).toMatch(/names is for self_signed/)
    expect(refused(`${backend}[tls]\nself_signed = true\nnames = ["a b"]\n`)).toMatch(/names is a list/)
    expect(refused(`${backend}[proxy_login]\nname = "Authentik"\nuser_header = "X-Authentik-Username"\nsecret_file = "${join(dir, 'peer.key')}"\n`)).toMatch(/\[proxy_login\] is for a listen on this machine behind the proxy/)
    // A start of nuthatch for each: seconds apiece on a slow CI runner.
  }, 60000)

  it('refuses plain HTTP beyond this machine, and TLS on a socket', () => {
    const run = (head: string, tail = '') => {
      const file = join(dir, 'listen.toml')
      writeFileSync(file, `${head}\ndev_user = "admin"\nstore = "${join(dir, 'store.sqlite')}"\n${backend}${tail}`)
      const out = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'main.ts'), file], { encoding: 'utf8', timeout: 15000 })
      expect(out.status, out.stderr).toBe(2)
      return out.stderr.trim().split('\n').at(-1) ?? ''
    }
    expect(run('listen = "0.0.0.0:7780"')).toMatch(/plain HTTP.*\[tls\]/)
    expect(run(`listen = "unix:${join(dir, 'n.sock')}"`, '[tls]\nself_signed = true\n')).toMatch(/\[tls\] is for listen = "address:port"/)
  }, 30000)
})

describe('TLS of its own', () => {
  it('serves HTTPS beyond this machine with a certificate it made, Secure cookies, and no trust in a client\'s X-Forwarded-For', async () => {
    const home = mkdtempSync(join(tmpdir(), 'nuthatch-tls-run-'))
    const hash = execFileSync('openssl', ['passwd', '-6', 'pw-for-tls'], { encoding: 'utf8' }).trim()
    writeFileSync(join(home, 'htpasswd'), `ann:${hash}\n`)
    const port = 20000 + Math.floor(Math.random() * 20000)
    const file = join(home, 'nuthatch.toml')
    writeFileSync(file, `listen = "0.0.0.0:${port}"\nhtpasswd = "${join(home, 'htpasswd')}"\nstore = "${join(home, 'store.sqlite')}"\n[tls]\nself_signed = true\nnames = ["nuthatch.test"]\n${backend}`)
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'main.ts'), file], { stdio: ['ignore', 'ignore', 'pipe'] })
    let said = ''
    child.stderr.on('data', (d: Buffer) => (said += d.toString()))
    try {
      await new Promise<void>((done, fail) => {
        const until = Date.now() + 15000
        const look = () => (said.includes('listening at https://') ? done() : Date.now() > until ? fail(new Error(said)) : setTimeout(look, 100))
        look()
      })
      const printed = /fingerprint ([0-9A-F:]{95})/.exec(said)?.[1]
      // Trusted as a browser does once accepted: that certificate alone, for the name configured.
      const ca = readFileSync(join(home, 'tls', 'self-signed.crt'))
      const served = await new Promise<string>((done, fail) => {
        const socket = connect({ host: '127.0.0.1', port, servername: 'nuthatch.test', ca }, () => {
          done(socket.getPeerCertificate().fingerprint256)
          socket.end()
        })
        socket.on('error', fail)
      })
      expect(printed).toBe(served)
      const login = (password: string) =>
        new Promise<{ status: number; cookie: string }>((done, fail) => {
          const body = JSON.stringify({ user: 'ann', password })
          const q = request({ host: '127.0.0.1', port, path: '/api/v1/login', method: 'POST', servername: 'nuthatch.test', ca, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Forwarded-For': '203.0.113.9' } }, (a) => {
            a.resume()
            a.on('end', () => done({ status: a.statusCode ?? 0, cookie: String(a.headers['set-cookie'] ?? '') }))
          })
          q.on('error', fail)
          q.end(body)
        })
      const good = await login('pw-for-tls')
      expect(good.status).toBe(200)
      expect(good.cookie).toMatch(/; Secure/)
      expect((await login('wrong')).status).toBe(401)
      // Nobody stands in front: the address is the connection's, not the header's.
      const db = new DatabaseSync(join(home, 'store.sqlite'), { readOnly: true })
      const failed = db.prepare("SELECT detail FROM audit WHERE action = 'login failed' ORDER BY id DESC LIMIT 1").get() as { detail: string }
      db.close()
      expect(failed.detail).not.toContain('203.0.113.9')
      expect(failed.detail).toMatch(/127\.0\.0\.1/)
    } finally {
      child.kill()
    }
  }, 30000)
})
