// Every notification held back for a while: the engines are told to send
// none (DISABLE_NOTIFICATIONS), so nothing is pushed, mailed or sent to a
// chat, by them or by nuthatch, and told to send again when the time is
// up. The engine still decides what a notification is; one that fell in
// the pause is not sent afterwards, a problem that lasts is told of again
// as the engine repeats it.
//
// Only this nuthatch's own backends: a site's are paused at the site.

import type { PauseState } from '@nuthatch/api'
import type { Backend } from './backend.ts'
import type { Store } from './store.ts'

/** Where the end of the pause is kept: seconds since 1970, or `open` for one that ends by hand. */
const MARK = 'pause-until'

export class Pause {
  private readonly store: Store
  private readonly backends: Backend[]
  private readonly now: () => number

  constructor(store: Store, backends: Backend[], now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.store = store
    this.backends = backends
    this.now = now
  }

  /** As the engines say it: paused when any of them sends none. */
  async state(): Promise<Omit<PauseState, 'may'>> {
    const off = await Promise.all(
      this.backends.map((backend) =>
        backend
          .query('GET status\nColumns: enable_notifications')
          .then((rows) => rows[0]?.[0] === 0)
          .catch(() => false),
      ),
    )
    if (!off.some(Boolean)) return { paused: false }
    const kept = Number(this.store.mark(MARK))
    return kept > 0 ? { paused: true, until: kept } : { paused: true }
  }

  /** For so many seconds; without a number, until resumed. */
  async pause(user: string, seconds: number | undefined): Promise<void> {
    const now = this.now()
    await this.tell(user, 'DISABLE_NOTIFICATIONS', now)
    this.store.setMark(MARK, seconds === undefined ? 'open' : String(now + seconds))
  }

  async resume(user: string): Promise<void> {
    // The mark goes first: an engine that is out of reach is not asked again and again.
    this.store.setMark(MARK, null)
    await this.tell(user, 'ENABLE_NOTIFICATIONS', this.now())
  }

  /** Ends a pause whose time is up. */
  async tick(): Promise<void> {
    const kept = Number(this.store.mark(MARK))
    if (kept > 0 && kept <= this.now()) await this.resume('nuthatch')
  }

  private async tell(user: string, command: string, now: number): Promise<void> {
    const line = `[${now}] ${command}`
    const failed: string[] = []
    for (const backend of this.backends) {
      try {
        await backend.command(line)
        this.store.audit(user, backend.name, 'command', line)
      } catch (err) {
        failed.push(`${backend.name}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (failed.length > 0) throw new Error(failed.join('; '))
  }
}
