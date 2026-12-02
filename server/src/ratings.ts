// How models did as the assistant: the ratings shipped in
// model-ratings.json (dev/assistant-bench), and those of tests run on
// this site, which go first.
import { readFileSync } from 'node:fs'

export type Rating = 'good' | 'mixed' | 'poor'

export interface Shipped {
  rating: Rating
  gpu_gb?: number
}

/** A model's name as rated: no :latest, nor the -ctx12k of a copy with another context. */
export function rated(name: string): string {
  return name.replace(/:latest$/, '').replace(/-ctx\d+k$/, '')
}

let shipped: { tested: string; models: Record<string, Shipped> } | undefined

/** The shipped ratings; none when the file cannot be read. */
export function shippedRatings(): { tested: string; models: Record<string, Shipped> } {
  if (shipped) return shipped
  try {
    const file = JSON.parse(readFileSync(new URL('./model-ratings.json', import.meta.url), 'utf8')) as { tested?: unknown; models?: unknown }
    const models: Record<string, Shipped> = {}
    for (const [name, r] of Object.entries((file.models ?? {}) as Record<string, Partial<Shipped>>)) {
      if (r.rating === 'good' || r.rating === 'mixed' || r.rating === 'poor') models[name] = { rating: r.rating, ...(typeof r.gpu_gb === 'number' ? { gpu_gb: r.gpu_gb } : {}) }
    }
    shipped = { tested: typeof file.tested === 'string' ? file.tested : '', models }
  } catch {
    shipped = { tested: '', models: {} }
  }
  return shipped
}
