// A drawing with the states of what it shows. A shape shows a host when a
// line of its label is the host's name; any shape or line may say instead,
// in its property `nuthatch` (draw.io: Edit Data), one or more of
//
//   host                    the host's state
//   host/service            the service's state
//   host/service:label      a number of the service, on the shape
//
// separated by `;`. The first host or service gives the colour; numbers are
// written on the shape. A host whose services are not all OK gets a mark
// with their worst state. Each shape that shows something leads to its page.

import type { Perf } from '@nuthatch/api'
import { parsePerfdata } from '@nuthatch/api'
import { type Model, graphModel, labelLines, readModel } from './drawio.ts'
import { renderModel } from './render.ts'
import { cleanSvg, drawingOf } from './svg.ts'
import { type XmlElement, XmlError, attr, el, elements, parseXml, setAttr } from './xml.ts'

export type DrawingFormat = 'svg' | 'drawio'

export interface Binding {
  host: string
  service?: string
  /** A number of the service, by its label. */
  label?: string
}

export interface HostState {
  backend: string
  state: number
  checked: boolean
  output: string
  acknowledged: boolean
  downtime: boolean
}

export interface ServiceState extends HostState {
  perf: Perf[]
}

export interface States {
  hosts: Map<string, HostState>
  /** By host, then service. */
  services: Map<string, Map<string, ServiceState>>
}

export interface Prepared {
  format: DrawingFormat
  /** The picture: the export, made safe, or drawn here. */
  svg: XmlElement
  model: Model
}

/** What a drawing is, by its root element (a drawing that is not XML is neither: an XmlError). */
export function formatOf(text: string): DrawingFormat {
  return parseXml(text).name === 'svg' ? 'svg' : 'drawio'
}

/** A drawing read and its picture made, before any state. */
export function prepare(text: string, prefix?: string): Prepared {
  const root = parseXml(text)
  if (root.name === 'svg') {
    const content = drawingOf(root)
    if (!content) throw new XmlError('an SVG without its drawing: in draw.io, export it with "Include a copy of my diagram"')
    return { format: 'svg', svg: cleanSvg(root, prefix), model: readModel(graphModel(parseXml(content))) }
  }
  const model = readModel(graphModel(root))
  return { format: 'drawio', svg: renderModel(model), model }
}

const MAX_BINDINGS = 4

/** One part of a `nuthatch` property. */
export function parseBinding(text: string): Binding | null {
  const t = text.trim()
  if (!t || t.length > 300) return null
  const slash = t.indexOf('/')
  if (slash < 0) return { host: t }
  const host = t.slice(0, slash).trim()
  const rest = t.slice(slash + 1).trim()
  if (!host || !rest) return null
  const colon = rest.lastIndexOf(':')
  if (colon > 0 && colon < rest.length - 1) return { host, service: rest.slice(0, colon).trim(), label: rest.slice(colon + 1).trim() }
  return { host, service: rest }
}

/** Each cell's bindings: its property, or a line of its label that is a host's name. */
export function bindingsOf(model: Model, hosts: Iterable<string>): Map<string, Binding[]> {
  const byName = new Map<string, string>()
  for (const h of hosts) byName.set(h.toLowerCase(), h)
  const out = new Map<string, Binding[]>()
  for (const cell of model.cells) {
    if (!cell.vertex && !cell.edge) continue
    const prop = cell.props.nuthatch
    if (prop !== undefined) {
      const list = prop
        .split(/[;\n]/)
        .map(parseBinding)
        .filter((b): b is Binding => b !== null)
        .slice(0, MAX_BINDINGS)
      if (list.length > 0) out.set(cell.id, list)
      continue
    }
    if (!cell.vertex) continue
    for (const line of labelLines(cell)) {
      const first = line.split(/\s+[·|–—-]\s+|\s+/)[0] ?? ''
      const host = byName.get(line.toLowerCase()) ?? byName.get(first.toLowerCase())
      if (host) {
        out.set(cell.id, [{ host }])
        break
      }
    }
  }
  return out
}

/** The hosts and services the bindings need, for the asking. */
export function wanted(bindings: Map<string, Binding[]>): { hosts: string[] } {
  const hosts = new Set<string>()
  for (const list of bindings.values()) for (const b of list) hosts.add(b.host)
  return { hosts: [...hosts] }
}

type Tone = 'ok' | 'warning' | 'critical' | 'unknown' | 'pending' | 'missing'
const TONE: Record<Tone, string> = {
  ok: 'var(--ok, #2e7d4f)',
  warning: 'var(--warning, #9a6a12)',
  critical: 'var(--critical, #c0392b)',
  unknown: 'var(--unknown, #7a5ba8)',
  pending: 'var(--pending, #6b7686)',
  missing: 'var(--pending, #6b7686)',
}
const SERVICE_TONES: Tone[] = ['ok', 'warning', 'critical', 'unknown']
const HOST_TONES: Tone[] = ['ok', 'critical', 'unknown']
const SERVICE_NAMES = ['OK', 'Warning', 'Critical', 'Unknown']
const HOST_NAMES = ['Up', 'Down', 'Unreachable']
/** Worse first: how bad a tone is, for the worst of several. */
const RANK: Record<Tone, number> = { ok: 0, pending: 1, missing: 1, unknown: 2, warning: 3, critical: 4 }

interface Look {
  tone: Tone
  text: string
  href?: string
  /** Taken care of: acknowledged or in a downtime. */
  quiet: boolean
}

const path = (...parts: string[]) => `/${parts.map(encodeURIComponent).join('/')}`

function look(b: Binding, states: States): Look {
  const host = states.hosts.get(b.host)
  if (b.service !== undefined) {
    const services = states.services.get(b.host)
    // `a/b:c` is the service `b:c` when there is one, else the number c of b.
    const whole = b.label !== undefined ? services?.get(`${b.service}:${b.label}`) : undefined
    const s = whole ?? services?.get(b.service)
    const name = whole ? `${b.service}:${b.label}` : b.service
    if (!s) return { tone: 'missing', text: `${b.host} / ${name}: not found`, quiet: false }
    const tone = s.checked ? (SERVICE_TONES[s.state] ?? 'unknown') : 'pending'
    const state = s.checked ? (SERVICE_NAMES[s.state] ?? `State ${s.state}`) : 'Pending'
    return { tone, text: `${b.host} / ${name}: ${state}${s.output ? ` · ${s.output}` : ''}`, href: path('service', s.backend, b.host, name), quiet: s.acknowledged || s.downtime }
  }
  if (!host) return { tone: 'missing', text: `${b.host}: not found`, quiet: false }
  const tone = host.checked ? (HOST_TONES[host.state] ?? 'unknown') : 'pending'
  const state = host.checked ? (HOST_NAMES[host.state] ?? `State ${host.state}`) : 'Pending'
  return { tone, text: `${b.host}: ${state}${host.output ? ` · ${host.output}` : ''}`, href: path('host', host.backend, b.host), quiet: host.acknowledged || host.downtime }
}

/** A host's services that are not OK: how many, and the worst of them. */
function serviceProblems(host: string, states: States): { count: number; tone: Tone } | null {
  let count = 0
  let worst: Tone = 'ok'
  for (const s of states.services.get(host)?.values() ?? []) {
    if (!s.checked || s.state === 0 || s.acknowledged || s.downtime) continue
    count++
    const t = SERVICE_TONES[s.state] ?? 'unknown'
    if (RANK[t] > RANK[worst]) worst = t
  }
  return count > 0 ? { count, tone: worst } : null
}

function numberText(b: Binding, states: States): string | null {
  if (b.service === undefined || b.label === undefined) return null
  const s = states.services.get(b.host)?.get(b.service)
  if (!s || states.services.get(b.host)?.has(`${b.service}:${b.label}`)) return null
  const p = s.perf.find((x) => x.label === b.label)
  if (!p) return '–'
  const v = Math.abs(p.value) >= 100 ? Math.round(p.value) : Math.round(p.value * 100) / 100
  if (p.unit === '%') return `${v}%`
  if (p.unit) return `${v} ${p.unit}`
  // A count without a unit says what it counts: "3 clients", "1 client", not "3".
  return `${v} ${v === 1 && /[a-rt-z]s$/i.test(b.label) ? b.label.slice(0, -1) : b.label}`
}

interface Bounds {
  x: number
  y: number
  w: number
  h: number
}

const NUMBERS = /-?\d*\.?\d+(?:e[-+]?\d+)?/gi

/** Where a shape is, from its own attributes (x, y, width, height; a path's or polygon's points). */
function boundsOf(shape: XmlElement): Bounds | null {
  const f = (name: string) => Number(attr(shape, name))
  switch (shape.name) {
    case 'rect': {
      const [x, y, w, h] = [f('x') || 0, f('y') || 0, f('width'), f('height')]
      return Number.isFinite(w) && Number.isFinite(h) ? { x, y, w, h } : null
    }
    case 'ellipse':
    case 'circle': {
      const rx = shape.name === 'circle' ? f('r') : f('rx')
      const ry = shape.name === 'circle' ? f('r') : f('ry')
      return Number.isFinite(rx) && Number.isFinite(ry) ? { x: f('cx') - rx, y: f('cy') - ry, w: 2 * rx, h: 2 * ry } : null
    }
    case 'path':
    case 'polygon': {
      const text = (shape.name === 'path' ? attr(shape, 'd') : attr(shape, 'points')) ?? ''
      // A path's numbers taken as x,y pairs: right for the boxes draw.io draws (M, L, Q, C, Z).
      if (shape.name === 'path' && /[aAhHvV]/.test(text)) return null
      const nums = (text.match(NUMBERS) ?? []).slice(0, 2000).map(Number)
      if (nums.length < 4) return null
      let [x0, y0, x1, y1] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]
      for (let i = 0; i + 1 < nums.length; i += 2) {
        x0 = Math.min(x0, nums[i]!)
        x1 = Math.max(x1, nums[i]!)
        y0 = Math.min(y0, nums[i + 1]!)
        y1 = Math.max(y1, nums[i + 1]!)
      }
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    }
  }
  return null
}

const SHAPES = new Set(['rect', 'ellipse', 'circle', 'path', 'polygon'])

/** The first shape drawn for a cell, depth first; not inside a label. */
function firstShape(g: XmlElement): XmlElement | null {
  for (const c of elements(g)) {
    if (c.name === 'foreignObject' || c.name === 'text' || c.name === 'switch') continue
    if (SHAPES.has(c.name)) return c
    if (c.name === 'g' && attr(c, 'data-cell-id') === undefined) {
      const inner = firstShape(c)
      if (inner) return inner
    }
  }
  return null
}

/** Every element with a data-cell-id, by it. */
function cellGroups(svg: XmlElement): Map<string, { g: XmlElement; parent: XmlElement }> {
  const out = new Map<string, { g: XmlElement; parent: XmlElement }>()
  const walk = (e: XmlElement, depth: number) => {
    if (depth > 64) return
    for (const c of elements(e)) {
      const id = attr(c, 'data-cell-id')
      if (id !== undefined && !out.has(id)) out.set(id, { g: c, parent: e })
      walk(c, depth + 1)
    }
  }
  walk(svg, 0)
  return out
}

const r1 = (v: number) => Math.round(v * 10) / 10

/** A mark on a shape's corner: how many of a host's services are not OK, in their worst colour. */
function badge(b: Bounds, count: number, tone: Tone): XmlElement {
  const r = 9
  const cx = b.x + b.w - 4
  const cy = b.y + 4
  return el('g', { class: 'nh-badge', 'pointer-events': 'none' }, [
    el('circle', { cx: r1(cx), cy: r1(cy), r, fill: TONE[tone], stroke: '#FFFFFF', 'stroke-width': 1.5 }),
    el('text', { x: r1(cx), y: r1(cy + 3.5), 'text-anchor': 'middle', 'font-size': 10, 'font-weight': 'bold', 'font-family': 'Helvetica, Arial, sans-serif', fill: '#FFFFFF' }, [String(Math.min(count, 99))]),
  ])
}

/** Numbers on a shape, at its bottom right, one above the other. */
function numberPills(b: Bounds, texts: string[]): XmlElement {
  // Side by side along the bottom edge, from the right; a row that would be wider than the
  // shape starts another above it.
  const g = el('g', { class: 'nh-numbers', 'pointer-events': 'none' })
  const h = 16
  let right = b.x + b.w - 4
  let y = b.y + b.h - 4 - h
  for (const text of texts.slice().reverse()) {
    const w = text.length * 6.6 + 10
    if (right - w < b.x + 4 && right < b.x + b.w - 4) {
      right = b.x + b.w - 4
      y -= h + 3
    }
    const x = right - w
    g.children.push(el('rect', { x: r1(x), y: r1(y), width: r1(w), height: h, rx: 8, fill: '#1E293B', 'fill-opacity': 0.85 }))
    g.children.push(el('text', { x: r1(x + w / 2), y: r1(y + 11.5), 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 'bold', 'font-family': 'Helvetica, Arial, sans-serif', fill: '#FFFFFF' }, [text]))
    right = x - 4
  }
  return g
}

export interface ApplyOptions {
  /** Each shape a link to its page under this address (an SVG on its own); else data-nh-href for the page's own handler. */
  base?: string
}

export interface Summary {
  /** Cells that show something, by their worst. */
  worst: number
  bound: number
  missing: string[]
}

/**
 * The states on the picture. A shape gets an outline of its colour (and a
 * wash of it when it is not OK); a line takes the colour; marks and numbers
 * go on top. The picture is changed in place.
 */
export function applyStates(p: Prepared, bindings: Map<string, Binding[]>, states: States, options: ApplyOptions = {}): Summary {
  const groups = cellGroups(p.svg)
  // Marks and numbers over everything: a container's own boxes are drawn after it.
  const top = el('g', { class: 'nh-marks', 'pointer-events': 'none' })
  let worstRank = 0
  const missing: string[] = []
  for (const [id, list] of bindings) {
    const found = groups.get(id)
    const cell = p.model.byId.get(id)
    if (!found || !cell) continue
    const { g, parent } = found
    const main = list.find((b) => b.label === undefined || states.services.get(b.host)?.has(`${b.service}:${b.label}`)) ?? list[0]!
    const l = look(main, states)
    if (l.tone === 'missing') missing.push(l.text)
    if (!l.quiet) worstRank = Math.max(worstRank, RANK[l.tone])
    const colourOf = TONE[l.tone]
    const extra: XmlElement[] = []
    if (cell.edge) {
      // A line: its strokes in the colour, a little wider.
      const paint = (e: XmlElement) => {
        for (const c of elements(e)) {
          if (c.name === 'path' || c.name === 'polyline' || c.name === 'line') {
            const stroke = attr(c, 'stroke')
            // draw.io's wide, unseen line to click on stays unseen.
            if (stroke && stroke !== 'none' && stroke !== 'transparent' && attr(c, 'stroke-opacity') !== '0') {
              setAttr(c, 'stroke', colourOf)
              const w = Number(attr(c, 'stroke-width') ?? 1)
              setAttr(c, 'stroke-width', String(Math.max(Number.isFinite(w) ? w : 1, 2.5)))
            }
            const fill = attr(c, 'fill')
            if (fill && fill !== 'none' && fill !== 'transparent') setAttr(c, 'fill', colourOf)
            // draw.io writes the colour in style too, which wins over the attribute.
            const css = attr(c, 'style')
            if (css !== undefined) {
              const kept = css.split(';').map((d) => d.trim()).filter((d) => d && !/^(stroke|fill|stroke-width)\s*:/.test(d))
              c.attrs = c.attrs.filter(([n]) => n !== 'style')
              if (kept.length > 0) c.attrs.push(['style', kept.join('; ')])
            }
            if (l.tone === 'missing') setAttr(c, 'stroke-dasharray', '4 4')
          } else if (c.name === 'g') paint(c)
        }
      }
      paint(g)
    } else {
      const shape = firstShape(g)
      const b = shape ? boundsOf(shape) : null
      if (b) {
        const ring = { x: b.x - 2, y: b.y - 2, width: b.w + 4, height: b.h + 4 }
        const rx = shape?.name === 'rect' ? Number(attr(shape, 'rx') ?? 0) + 2 : 4
        const round = shape?.name === 'ellipse' || shape?.name === 'circle'
        const wash = l.tone === 'ok' ? 0 : l.quiet ? 0.08 : 0.18
        const common = { fill: colourOf, 'fill-opacity': wash, stroke: colourOf, 'stroke-width': 3, 'stroke-dasharray': l.quiet || l.tone === 'missing' ? '6 4' : undefined, 'pointer-events': 'none', class: `nh-state nh-${l.tone}` }
        extra.push(
          round
            ? el('ellipse', { cx: r1(b.x + b.w / 2), cy: r1(b.y + b.h / 2), rx: r1(b.w / 2 + 2), ry: r1(b.h / 2 + 2), ...common })
            : el('rect', { x: r1(ring.x), y: r1(ring.y), width: r1(ring.width), height: r1(ring.height), rx: r1(Number.isFinite(rx) ? rx : 4), ...common }),
        )
        if (main.service === undefined) {
          const problems = states.hosts.get(main.host)?.state === 0 ? serviceProblems(main.host, states) : null
          if (problems) top.children.push(badge(b, problems.count, problems.tone))
        }
        const numbers = list.map((x) => numberText(x, states)).filter((t): t is string => t !== null)
        if (numbers.length > 0) top.children.push(numberPills(b, numbers))
      }
    }
    g.children.push(...extra)
    // What it is, on hovering; where it leads, on a click.
    const titles = list.map((x) => (x === main ? l.text : x.label !== undefined ? `${x.host} / ${x.service} · ${x.label}: ${numberText(x, states) ?? '–'}` : look(x, states).text))
    g.children.unshift(el('title', {}, [titles.join('\n')]))
    setAttr(g, 'class', 'nh-bound')
    if (l.href) {
      if (options.base !== undefined) {
        const at = parent.children.indexOf(g)
        parent.children[at] = el('a', { href: `${options.base}${l.href}`, target: '_top' }, [g])
      } else setAttr(g, 'data-nh-href', l.href)
    }
  }
  if (top.children.length > 0) p.svg.children.push(top)
  // As a panel's outline takes it: 0 OK, 1 warning, 2 critical, 3 unknown.
  const worst = worstRank === 4 ? 2 : worstRank === 3 ? 1 : worstRank === 2 ? 3 : 0
  return { worst, bound: bindings.size, missing }
}

/** The states from rows of the hosts and services tables (as /api/v1/query gives them). */
export function statesFrom(hostRows: Record<string, unknown>[], serviceRows: Record<string, unknown>[]): States {
  const flag = (v: unknown) => Number(v ?? 0) > 0
  const text = (v: unknown) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, 300)
  const hosts = new Map<string, HostState>()
  for (const r of hostRows) {
    const name = String(r.name ?? '')
    if (!name || hosts.has(name)) continue
    hosts.set(name, { backend: String(r.backend ?? ''), state: Number(r.state ?? 0), checked: Number(r.has_been_checked ?? 1) !== 0, output: text(r.plugin_output), acknowledged: flag(r.acknowledged), downtime: flag(r.scheduled_downtime_depth) })
  }
  const services = new Map<string, Map<string, ServiceState>>()
  for (const r of serviceRows) {
    const host = String(r.host_name ?? '')
    const name = String(r.description ?? '')
    if (!host || !name) continue
    let of = services.get(host)
    if (!of) services.set(host, (of = new Map()))
    if (of.has(name)) continue
    of.set(name, {
      backend: String(r.backend ?? ''),
      state: Number(r.state ?? 0),
      checked: Number(r.has_been_checked ?? 1) !== 0,
      output: text(r.plugin_output),
      acknowledged: flag(r.acknowledged),
      downtime: flag(r.scheduled_downtime_depth),
      perf: parsePerfdata(String(r.perf_data ?? '')),
    })
  }
  return { hosts, services }
}
