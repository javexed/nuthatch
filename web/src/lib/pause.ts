// Every notification held back for a while (the server's pause.ts): what
// the bar and This device show of it, asked for now and then.
import type { PauseState } from '@nuthatch/api'
import { ref } from 'vue'
import { api } from '../stores/session'

export const pause = ref<PauseState>()

export async function refreshPause(): Promise<void> {
  pause.value = await api.pause().catch(() => pause.value)
}

/** When a pause ends, as a time of today or a day and a time. */
export function until(seconds: number, now = new Date()): string {
  const end = new Date(seconds * 1000)
  const time = end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return end.toDateString() === now.toDateString() ? time : `${end.toLocaleDateString([], { weekday: 'short' })} ${time}`
}
