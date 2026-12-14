// The offer to install: kept when the browser makes it, used once, and
// gone when the app is installed; and where it has to be done by hand.
import { describe, expect, it } from 'vitest'
import { byHand, install, installable, listen } from './install'

function browser() {
  const handlers: Record<string, (event: Event) => void> = {}
  listen({ addEventListener: (name: string, handler: unknown) => (handlers[name] = handler as (event: Event) => void) } as unknown as Window)
  return (name: string, event: Event) => handlers[name]?.(event)
}

function offer(outcome: 'accepted' | 'dismissed') {
  const seen = { prevented: 0, prompted: 0 }
  const event = {
    preventDefault: () => seen.prevented++,
    prompt: async () => void seen.prompted++,
    userChoice: Promise.resolve({ outcome }),
  }
  return { event: event as unknown as Event, seen }
}

describe('installing from the browser', () => {
  it('keeps the offer, in place of the browser bar, and asks once', async () => {
    const fire = browser()
    expect(installable.value).toBe(false)
    const { event, seen } = offer('dismissed')
    fire('beforeinstallprompt', event)
    expect(seen.prevented).toBe(1)
    expect(installable.value).toBe(true)
    await install()
    expect(seen.prompted).toBe(1)
    expect(installable.value).toBe(false)
    await install()
    expect(seen.prompted).toBe(1)
  })

  it('offers nothing once installed', () => {
    const fire = browser()
    fire('beforeinstallprompt', offer('accepted').event)
    expect(installable.value).toBe(true)
    fire('appinstalled', new Event('appinstalled'))
    expect(installable.value).toBe(false)
  })

  it('knows where it is done by hand', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
    const ipad = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
    expect(byHand(iphone, 5, false)).toBe(true)
    expect(byHand(iphone, 5, true)).toBe(false)
    expect(byHand(ipad, 5, false)).toBe(true)
    expect(byHand(ipad, 0, false)).toBe(false)
    expect(byHand(iphone.replace('Version/18.0', 'CriOS/130.0'), 5, false)).toBe(false)
    expect(byHand('Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36', 5, false)).toBe(false)
  })
})
