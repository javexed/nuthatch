import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { AssistantAction, AssistantTurn, Command } from '@nuthatch/api'
import { type Target, acknowledge, comment, downtime, recheck, targetName } from '../lib/commands'
import { api } from './session'

/** The page a question is asked from. */
export interface About {
  backend: string
  host: string
  service?: string
}

/** An action the assistant proposed, as the user may change it before applying it. */
export interface Card {
  action: AssistantAction
  comment: string
  hours: number
  state: 'ready' | 'sending' | 'sent' | 'dismissed'
  /** What did not go: each target's error. */
  errors: string[]
}

/** A turn as shown: an answer also lists what it looked at, and the actions it proposes. */
export interface Shown {
  role: 'user' | 'assistant'
  text: string
  looked: string[]
  cards: Card[]
  failed?: string
}

export function targets(action: AssistantAction): Target[] {
  return action.targets.map((t) => ({ backend: action.backend, host: t.host, ...(t.service !== undefined ? { service: t.service } : {}) }))
}

/** The commands a card sends for one target, as the page's buttons would. */
function commandsFor(card: Card, target: Target, now: number): Command[] {
  const text = card.comment.trim()
  switch (card.action.action) {
    case 'acknowledge':
      return [acknowledge(target, { comment: text, sticky: true, notify: true, persistent: false })]
    case 'downtime':
      return downtime(target, { comment: text, start: now, end: now + card.hours * 3600, fixed: true, duration: 0, withServices: true })
    case 'recheck':
      return [recheck(target, now)]
    case 'comment':
      return [comment(target, text)]
  }
}

/** The conversation with the assistant, kept while the page is open. */
export const useAssistant = defineStore('assistant', () => {
  const open = ref(false)
  const turns = ref<Shown[]>([])
  const busy = ref(false)
  let abort: AbortController | null = null

  /** What the server is sent: question and answer pairs that worked, and the new question. */
  function history(question: string): AssistantTurn[] {
    const out: AssistantTurn[] = []
    for (let n = 0; n + 1 < turns.value.length; n += 2) {
      const [q, a] = [turns.value[n], turns.value[n + 1]]
      if (q && a && a.text.trim() !== '' && !a.failed) out.push({ role: 'user', text: q.text }, { role: 'assistant', text: a.text })
    }
    return [...out.slice(-38), { role: 'user', text: question }]
  }

  async function ask(question: string, about?: About): Promise<void> {
    const text = question.trim()
    if (text === '' || busy.value) return
    const sent = history(text)
    turns.value.push({ role: 'user', text, looked: [], cards: [] })
    turns.value.push({ role: 'assistant', text: '', looked: [], cards: [] })
    const answer = turns.value[turns.value.length - 1] as Shown
    busy.value = true
    abort = new AbortController()
    try {
      await api.ask(
        sent,
        about,
        (event) => {
          if (event.kind === 'text') answer.text += event.text
          else if (event.kind === 'tool') answer.looked.push(event.text)
          else if (event.kind === 'action') answer.cards.push({ action: event.action, comment: event.action.comment ?? '', hours: event.action.hours ?? 1, state: 'ready', errors: [] })
          else if (event.kind === 'error') answer.failed = event.error
        },
        abort.signal,
      )
    } catch (err) {
      if (!abort.signal.aborted) answer.failed = err instanceof Error ? err.message : String(err)
      else if (answer.text === '') answer.failed = 'stopped'
    } finally {
      busy.value = false
      abort = null
    }
  }

  /** Opens the panel and asks about a host or service. */
  function explain(about: About): void {
    open.value = true
    void ask('Explain this problem.', about)
  }

  function stop(): void {
    abort?.abort()
  }

  /** Sends what a card proposes, as the user has it now; once only. */
  async function apply(card: Card): Promise<void> {
    if (card.state !== 'ready') return
    card.state = 'sending'
    card.errors = []
    const now = Math.floor(Date.now() / 1000)
    let sent = 0
    for (const target of targets(card.action)) {
      try {
        for (const command of commandsFor(card, target, now)) {
          await api.command({ ...command, via: 'assistant' })
          sent++
        }
      } catch (err) {
        card.errors.push(`${targetName(target)}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    // Only where no command at all went can it be tried again: a second
    // try would repeat what did.
    card.state = sent > 0 ? 'sent' : 'ready'
  }

  function clear(): void {
    stop()
    turns.value = []
  }

  /** Whether a card's commands are still going out. */
  const sending = computed(() => turns.value.some((t) => t.cards.some((c) => c.state === 'sending')))

  return { open, turns, busy, sending, ask, explain, stop, clear, apply }
})
