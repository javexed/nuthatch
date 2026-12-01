// Agents that join without nuthatch reaching their host first. Someone
// with config_edit makes a join code; on a machine, as root, one command
// with it (curl .../agent/join/<code> | sudo sh) asks to join, says the
// machine's name and system, and waits. In nuthatch the machine shows
// as waiting; approved (under the name chosen), it is given the agent's
// install script, as an install from a host's page gives it; refused, it
// is told so. Nothing is installed, and no host added, before someone
// approves it.
//
// A code lets a machine ask, nothing more. It is kept hashed, ends after
// so many hours, and may be used so many times; it can be taken back.
// What waits is kept in memory: after a restart of nuthatch, the command
// is run again.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { type Pin, curlTls } from './agents.ts'
import { Refused } from './policy.ts'
import type { Store } from './store.ts'

/** How long a machine waits for an answer, and how often it asks. */
export const WAIT_FOR = 60 * 60_000
const ASK_EVERY = 10

/** A join code, as kept (its hash) and shown (never the code again). */
export interface JoinCode {
  id: string
  hash: string
  backend: string
  /** nuthatch as the machine reaches it, and its certificate's pin. */
  base: string
  address: string
  pin?: Pin
  made: number
  by: string
  until: number
  uses: number
  used: number
}

/** A machine that asked to join, waiting for an answer. */
export interface Waiting {
  id: string
  /** What it asks with, for its answer. */
  ticket: string
  code: string
  backend: string
  name: string
  os: string
  arch: string
  from: string
  at: number
  /** nuthatch as it reaches it, from its code: a code used up is gone. */
  base: string
  address: string
  pin?: Pin
  /** The install script, once approved; refused, or still waiting. */
  answer: { script: string } | 'refused' | undefined
  /** Being approved: not to be approved twice. */
  settling?: boolean
  /** When it was answered, to forget it if it never comes for the answer. */
  answered?: number
}

const hashOf = (code: string) => createHash('sha256').update(code).digest('hex')
const KEY = 'agent-join-codes'

/** What a machine says of itself, as text that can be shown: without
 * controls or format characters (a right-to-left mark, a zero width), which
 * could make what is shown beside it read otherwise. */
function said(value: unknown, most: number): string {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, most) : ''
}

export class Joins {
  private readonly store: Store
  private readonly waiting = new Map<string, Waiting>()

  constructor(store: Store) {
    this.store = store
  }

  private codes(): JoinCode[] {
    try {
      const found = JSON.parse(this.store.pref('', KEY) ?? '[]') as JoinCode[]
      return Array.isArray(found) ? found : []
    } catch {
      return []
    }
  }

  private keep(codes: JoinCode[]): void {
    this.store.setPref('', KEY, JSON.stringify(codes))
  }

  /** The codes of a backend still in force, for the Config page. */
  list(backend: string, now = Date.now()): Omit<JoinCode, 'hash' | 'pin'>[] {
    const live = this.codes().filter((c) => c.until > now && c.used < c.uses)
    if (live.length !== this.codes().length) this.keep(live)
    return live.filter((c) => c.backend === backend).map(({ hash: _h, pin: _p, ...shown }) => shown)
  }

  /** A new code: the code itself, shown once. */
  make(backend: string, by: string, hours: number, uses: number, where: { base: string; address: string; pin?: Pin }, now = Date.now()): { code: string; join: JoinCode } {
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 30) throw new Refused('hours: 1 to 720')
    if (!Number.isInteger(uses) || uses < 1 || uses > 1000) throw new Refused('uses: 1 to 1000')
    const code = randomBytes(18).toString('base64url')
    const join: JoinCode = { id: randomBytes(6).toString('hex'), hash: hashOf(code), backend, ...where, made: now, by, until: now + hours * 3600_000, uses, used: 0 }
    this.keep([...this.codes().filter((c) => c.until > now), join])
    return { code, join }
  }

  /** Takes a code back; what waits by it waits no more. */
  revoke(backend: string, id: string): boolean {
    const codes = this.codes()
    const kept = codes.filter((c) => !(c.backend === backend && c.id === id))
    if (kept.length === codes.length) return false
    this.keep(kept)
    for (const [ticket, w] of this.waiting) if (w.code === id && w.answer === undefined) this.waiting.delete(ticket)
    return true
  }

  /** The code a machine gives, while in force. */
  find(code: string, now = Date.now()): JoinCode | undefined {
    const hash = Buffer.from(hashOf(code), 'hex')
    return this.codes().find((c) => c.until > now && c.used < c.uses && timingSafeEqual(Buffer.from(c.hash, 'hex'), hash))
  }

  /** Forgets what waited too long, and answers never come for: an
   * approved one holds an install script with a live token. */
  private sweep(now: number): void {
    for (const [ticket, w] of this.waiting) {
      if (now - w.at > WAIT_FOR + 60_000 || (w.answered !== undefined && now - w.answered > 10 * 60_000)) this.waiting.delete(ticket)
    }
  }

  /** A machine asks to join by a code: its ticket to ask for the answer by. */
  ask(code: string, sent: Record<string, unknown>, from: string, now = Date.now()): { ticket: string; join: JoinCode; name: string } {
    this.sweep(now)
    const join = this.find(code, now)
    if (!join) throw new Refused('this join code is not in force')
    const name = said(sent.name, 64)
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name)) throw new Refused('a name of letters, digits, ., - and _')
    // Too many waiting from one code: no more, until answered.
    const open = [...this.waiting.values()].filter((w) => w.code === join.id && w.answer === undefined && now - w.at < WAIT_FOR)
    if (open.length >= 50) throw new Refused('too many machines wait by this code')
    this.keep(this.codes().map((c) => (c.id === join.id ? { ...c, used: c.used + 1 } : c)))
    const ticket = randomBytes(18).toString('base64url')
    // An IPv4 client of a dual-stack listen, as itself.
    const address = from.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1')
    this.waiting.set(ticket, { id: randomBytes(6).toString('hex'), ticket, code: join.id, backend: join.backend, name, os: said(sent.os, 80), arch: said(sent.arch, 20), from: address, at: now, base: join.base, address: join.address, ...(join.pin ? { pin: join.pin } : {}), answer: undefined })
    return { ticket, join, name }
  }

  /** What a machine is told when it asks by its ticket. */
  answer(ticket: string, now = Date.now()): Waiting['answer'] | 'waiting' | 'gone' {
    const w = this.waiting.get(ticket)
    if (!w || now - w.at > WAIT_FOR + 60_000) {
      if (w) this.waiting.delete(ticket)
      return 'gone'
    }
    if (w.answer === undefined) return 'waiting'
    // Told once.
    this.waiting.delete(ticket)
    return w.answer
  }

  /** The machines of a backend waiting for an answer, for the Config page. */
  waitingFor(backend: string, now = Date.now()): Pick<Waiting, 'id' | 'backend' | 'name' | 'os' | 'arch' | 'from' | 'at'>[] {
    this.sweep(now)
    return [...this.waiting.values()]
      .filter((w) => w.backend === backend && w.answer === undefined && now - w.at < WAIT_FOR)
      .map(({ id, backend: b, name, os, arch, from, at }) => ({ id, backend: b, name, os, arch, from, at }))
  }

  /** One that waits, by its id, not being answered already. */
  get(backend: string, id: string): Waiting | undefined {
    return [...this.waiting.values()].find((w) => w.backend === backend && w.id === id && w.answer === undefined && !w.settling)
  }

  settle(w: Waiting, answer: { script: string } | 'refused', now = Date.now()): void {
    w.answer = answer
    w.answered = now
    w.settling = false
  }
}

/** The script a machine runs to ask to join, and to install once approved. */
export function joinScript(base: string, code: string, pin: Pin | undefined): string {
  const curl = `curl -sS --connect-timeout 10${curlTls(pin, base)}`
  return `#!/bin/sh
# Asks nuthatch to let this machine in as a monitored host, and waits for
# someone to approve it there; then installs checkd's agent.
set -eu
[ "$(id -u)" = 0 ] || { echo "Run it as root: ... | sudo sh" >&2; exit 1; }
name=$(hostname -s 2>/dev/null || uname -n)
os=$( (. /etc/os-release && printf '%s' "$PRETTY_NAME") 2>/dev/null || uname -s)
arch=$(uname -m)
dir=$(mktemp -d)
# Removed also when stopped (dash runs no EXIT trap on a signal): it holds
# the ticket, and the install script with its token once approved.
trap 'rm -rf "$dir"' EXIT
trap 'rm -rf "$dir"; exit 1' INT TERM HUP
code=$(${curl} -o "$dir/ticket" -w '%{http_code}' -X POST --data-urlencode "name=$name" --data-urlencode "os=$os" --data-urlencode "arch=$arch" '${base}/agent/join/${code}') || code=000
[ "$code" = 200 ] || { echo "nuthatch did not take the request ($code): $(cat "$dir/ticket" 2>/dev/null)" >&2; exit 1; }
ticket=$(cat "$dir/ticket")
echo "Asked to join as $name. Approve it in nuthatch: Config, Agents, Waiting to join."
i=0
while [ $i -lt ${Math.ceil(WAIT_FOR / 1000 / ASK_EVERY)} ]; do
  sleep ${ASK_EVERY}
  code=$(${curl} -o "$dir/answer" -w '%{http_code}' '${base}/agent/join/wait/'"$ticket") || code=000
  case $code in
    200) echo "Approved: installing the agent."; sh "$dir/answer"; exit $? ;;
    202) i=$((i + 1)) ;;
    403) echo "Refused in nuthatch." >&2; exit 1 ;;
    404) echo "No longer waited for (nuthatch restarted, or the code was taken back): run the command again." >&2; exit 1 ;;
    *) i=$((i + 1)) ;;
  esac
done
echo "Not approved within the hour: run the command again." >&2
exit 1
`
}
