// Installing nuthatch as an app from the browser. Chromium browsers say
// when they would (beforeinstallprompt) and let a page ask on a click;
// Safari on an iPhone or iPad says nothing, and there it is done by hand
// from the Share menu.
import { ref } from 'vue'

/** What a Chromium browser hands over when the page can be installed. */
interface Offer extends Event {
  prompt(): Promise<unknown>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let offer: Offer | undefined
/** Whether the browser would install nuthatch now, if asked. */
export const installable = ref(false)

/** Keeps the browser's offer for a button to use, in place of the browser's own bar. */
export function listen(target: Pick<Window, 'addEventListener'>): void {
  target.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    offer = event as Offer
    installable.value = true
  })
  target.addEventListener('appinstalled', () => {
    offer = undefined
    installable.value = false
  })
}

/** Asks the browser to install; an offer is good for one asking. */
export async function install(): Promise<void> {
  const asked = offer
  if (!asked) return
  offer = undefined
  installable.value = false
  await asked.prompt()
  await asked.userChoice.catch(() => undefined)
}

/** Safari on an iPhone or iPad (an iPad says it is a Mac, with a touch screen), not yet on the Home Screen. */
export function byHand(agent: string, touchPoints: number, standalone: boolean): boolean {
  if (standalone) return false
  const apple = /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && touchPoints > 1)
  // The other browsers there are Safari underneath but cannot add to the Home Screen the same way.
  return apple && !/CriOS|FxiOS|EdgiOS/.test(agent)
}
