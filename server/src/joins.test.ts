import { describe, expect, it } from 'vitest'
import { Joins, WAIT_FOR } from './joins.ts'
import { Store } from './store.ts'

describe('join codes', () => {
  const where = { base: 'https://nuthatch.example.test', address: 'nuthatch.example.test' }

  it('end after their hours, and are kept hashed', () => {
    const store = new Store(':memory:')
    const joins = new Joins(store)
    const now = Date.parse('2026-11-30T12:00:00Z')
    const { code, join } = joins.make('site', 'ops', 2, 5, where, now)
    expect(store.pref('', 'agent-join-codes')).not.toContain(code)
    expect(joins.find(code, now + 2 * 3600_000 - 1)?.id).toBe(join.id)
    expect(joins.find(code, now + 2 * 3600_000)).toBeUndefined()
    expect(() => joins.ask(code, { name: 'box' }, '192.0.2.9', now + 3 * 3600_000)).toThrow('not in force')
    expect(joins.list('site', now + 3 * 3600_000)).toEqual([])
    expect(joins.find('wrong', now)).toBeUndefined()
  })

  it('wait an hour for an answer, then are no longer waited for', () => {
    const joins = new Joins(new Store(':memory:'))
    const now = Date.parse('2026-11-30T12:00:00Z')
    const { code } = joins.make('site', 'ops', 24, 1, where, now)
    const { ticket } = joins.ask(code, { name: 'box', os: 'x\u0007y' }, '192.0.2.9', now)
    expect(joins.waitingFor('site', now)).toMatchObject([{ name: 'box', os: 'xy', from: '192.0.2.9' }])
    expect(joins.answer(ticket, now + 60_000)).toBe('waiting')
    expect(joins.waitingFor('site', now + WAIT_FOR)).toEqual([])
    expect(joins.answer(ticket, now + WAIT_FOR + 120_000)).toBe('gone')
  })
})
