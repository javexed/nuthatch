// A .drawio drawing as SVG, drawn here: boxes (rectangles, rounded, ellipses,
// rhombuses), containers (swimlanes), text and lines with their arrows, in
// the drawing's colours and fonts. Not drawn: pictures and icons, and HTML
// beyond bold, italic, a size and a colour per run. Every cell is a <g
// data-cell-id>, as in an SVG draw.io exported, so both are coloured alike.
// Everything here is made from numbers and text: nothing of the drawing is
// copied in as markup.

import { type Cell, type Model, type Point, labelLines } from './drawio.ts'
import { type XmlElement, type XmlNode, el } from './xml.ts'

interface Run {
  text: string
  bold: boolean
  italic: boolean
  size?: number
  color?: string
}

const COLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20}|rgba?\([\d\s.,%]{5,40}\))$/

/** A colour of the drawing, or none: nothing but a colour goes into the SVG. */
export function colour(value: string | undefined, fallback: string): string {
  if (value === undefined || value === '' || value === 'default') return fallback
  if (value === 'none') return 'none'
  return COLOR.test(value) ? value : fallback
}

const FONT = /^[\w ,'-]{1,80}$/
const font = (value: string | undefined) => `${value && FONT.test(value) ? value.replace(/'/g, '') : 'Helvetica'}, Arial, sans-serif`
const n = (value: number) => Math.round(value * 100) / 100
const style = (s: Record<string, string>, key: string, fallback: number) => {
  const v = Number(s[key])
  return Number.isFinite(v) ? v : fallback
}

/** A label's lines, each a list of runs. HTML gives bold, italic, a size and a colour. */
export function labelRuns(cell: Cell): Run[][] {
  const base = { bold: (style(cell.style, 'fontStyle', 0) & 1) === 1, italic: (style(cell.style, 'fontStyle', 0) & 2) === 2 }
  if (cell.style.html !== '1') return labelLines(cell).map((text) => [{ text, ...base }])
  const lines: Run[][] = [[]]
  // Open tags as a stack of how the text is under each; deeper than MAX_OPEN, as at MAX_OPEN.
  const MAX_OPEN = 32
  const stack: Omit<Run, 'text'>[] = []
  let deeper = 0
  const now = (): Omit<Run, 'text'> => stack[stack.length - 1] ?? base
  const decode = (t: string) =>
    t.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#(\d{1,7});/g, (_, d: string) => {
        const code = Number(d)
        return code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff) ? String.fromCodePoint(code) : '\ufffd'
      }).replace(/&amp;/g, '&')
  const parts = cell.value.split(/(<[^<>]{0,500}>)/)
  for (const part of parts) {
    if (!part) continue
    const tag = /^<(\/?)([a-zA-Z0-9]+)([^>]*)>$/.exec(part)
    if (!tag) {
      const text = decode(part).replace(/\s+/g, ' ')
      if (text) lines[lines.length - 1]!.push({ text, ...now() })
      continue
    }
    const [, close, nameRaw, rest] = tag
    const name = nameRaw!.toLowerCase()
    if (name === 'br') {
      lines.push([])
      continue
    }
    const block = ['div', 'p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(name)
    if (close) {
      if (deeper > 0) deeper--
      else stack.pop()
      if (block && lines[lines.length - 1]!.length > 0) lines.push([])
      continue
    }
    if (rest?.endsWith('/')) continue
    if (block && lines[lines.length - 1]!.length > 0) lines.push([])
    const set: Partial<Run> = {}
    if (name === 'b' || name === 'strong' || /^h\d$/.test(name)) set.bold = true
    if (name === 'i' || name === 'em') set.italic = true
    const css = /style\s*=\s*["']([^"']*)["']/i.exec(rest ?? '')?.[1] ?? ''
    const size = /font-size\s*:\s*([\d.]+)px/i.exec(css)?.[1]
    if (size) set.size = Number(size)
    const weight = /font-weight\s*:\s*(\w+)/i.exec(css)?.[1]
    if (weight) set.bold = weight === 'bold' || Number(weight) >= 600
    const c = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(css)?.[1]?.trim() ?? /color\s*=\s*["']?([#\w]+)/i.exec(rest ?? '')?.[1]
    if (c && COLOR.test(c)) set.color = c
    if (stack.length >= MAX_OPEN) deeper++
    else stack.push({ ...now(), ...set })
  }
  return lines.filter((l) => l.some((r) => r.text.trim()))
}

/** Lines broken into lines that fit a width, by a guess of each letter's width. */
function wrap(lines: Run[][], width: number, size: number): Run[][] {
  if (width <= 0) return lines
  const out: Run[][] = []
  for (const line of lines) {
    let current: Run[] = []
    let used = 0
    for (const run of line) {
      const per = (run.size ?? size) * (run.bold ? 0.6 : 0.55)
      for (const word of run.text.split(/(?<= )/)) {
        const w = word.length * per
        if (used + w > width && used > 0 && word.trim()) {
          out.push(current)
          current = []
          used = 0
        }
        const last = current[current.length - 1]
        const text = used === 0 ? word.trimStart() : word
        if (last && last.bold === run.bold && last.italic === run.italic && last.size === run.size && last.color === run.color) last.text += text
        else if (text) current.push({ ...run, text })
        used += w
      }
    }
    out.push(current)
  }
  return out
}

/** A label in a box: where the style puts it, in its font. */
function label(cell: Cell, box: { x: number; y: number; w: number; h: number }, vertical = false): XmlElement | null {
  const s = cell.style
  const size = style(s, 'fontSize', 12)
  const spacing = style(s, 'spacing', 2)
  const left = box.x + spacing + style(s, 'spacingLeft', 0)
  const right = box.x + box.w - spacing - style(s, 'spacingRight', 0)
  const top = box.y + spacing + style(s, 'spacingTop', 0)
  const bottom = box.y + box.h - spacing - style(s, 'spacingBottom', 0)
  let lines = labelRuns(cell)
  if (lines.length === 0) return null
  if (!vertical && s.whiteSpace === 'wrap') lines = wrap(lines, right - left, size)
  const align = s.align ?? 'center'
  const valign = s.verticalAlign ?? 'middle'
  const lineHeight = (line: Run[]) => Math.max(...line.map((r) => r.size ?? size), size * 0.6) * 1.2
  const total = lines.reduce((sum, l) => sum + lineHeight(l), 0)
  const anchor = align === 'left' ? 'start' : align === 'right' ? 'end' : 'middle'
  const x = align === 'left' ? left : align === 'right' ? right : (left + right) / 2
  let y = valign === 'top' ? top : valign === 'bottom' ? bottom - total : (top + bottom) / 2 - total / 2
  const colourOf = colour(s.fontColor, '#000000')
  const tspans: XmlNode[] = []
  for (const line of lines) {
    const h = lineHeight(line)
    y += h
    tspans.push(
      el('tspan', { x: n(x), y: n(y - h * 0.25) }, line.map((r) =>
        el('tspan', {
          'font-weight': r.bold ? 'bold' : undefined,
          'font-style': r.italic ? 'italic' : undefined,
          'font-size': r.size !== undefined ? n(r.size) : undefined,
          fill: r.color !== undefined ? colour(r.color, colourOf) : undefined,
        }, [r.text]),
      )),
    )
  }
  const attrs: Record<string, string | number> = { 'font-family': font(s.fontFamily), 'font-size': n(size), fill: colourOf, 'text-anchor': anchor }
  if ((style(s, 'fontStyle', 0) & 4) === 4) attrs['text-decoration'] = 'underline'
  if (vertical) {
    // A swimlane's title on its side: turned a quarter, about the middle of its strip.
    const cx = box.x + box.w / 2
    const cy = box.y + box.h / 2
    const t = el('text', { ...attrs, 'text-anchor': 'middle', transform: `rotate(-90 ${n(cx)} ${n(cy)})` }, [])
    let yy = cy - total / 2
    for (const line of lines) {
      const h = lineHeight(line)
      yy += h
      t.children.push(el('tspan', { x: n(cx), y: n(yy - h * 0.25) }, line.map((r) => el('tspan', { 'font-weight': r.bold ? 'bold' : undefined, 'font-size': r.size, fill: r.color ? colour(r.color, colourOf) : undefined }, [r.text]))))
    }
    return t
  }
  return el('text', attrs, tspans)
}

function stroke(s: Record<string, string>, fallback: string): Record<string, string | number | undefined> {
  const dashed = s.dashed === '1'
  const pattern = s.dashPattern && /^[\d. ]{1,40}$/.test(s.dashPattern) ? s.dashPattern : '6 4'
  const opacity = style(s, 'opacity', 100)
  return {
    stroke: colour(s.strokeColor, fallback),
    'stroke-width': n(style(s, 'strokeWidth', 1)),
    'stroke-dasharray': dashed ? pattern : undefined,
    opacity: opacity < 100 ? n(Math.max(0, opacity) / 100) : undefined,
  }
}

function radius(s: Record<string, string>, w: number, h: number): number {
  if (s.rounded !== '1') return 0
  const arc = style(s, 'arcSize', 15)
  const r = s.absoluteArcSize === '1' ? arc / 2 : (Math.min(w, h) * arc) / 100
  return Math.min(r, w / 2, h / 2)
}

function vertex(cell: Cell): XmlElement {
  const s = cell.style
  const g = el('g', { 'data-cell-id': cell.id })
  const { x, y, w, h } = cell
  const isText = 'text' in s || s.shape === 'text'
  const fill = colour(s.fillColor, isText ? 'none' : '#FFFFFF')
  const line = stroke(s, isText ? 'none' : '#000000')
  if ('point' in s || s.shape === 'waypoint') return g
  if ('swimlane' in s || s.shape === 'swimlane') {
    const start = style(s, 'startSize', 26)
    const across = s.horizontal !== '0'
    const r = radius(s, w, h)
    const body = colour(s.swimlaneFillColor, 'none')
    g.children.push(el('rect', { x: n(x), y: n(y), width: n(w), height: n(h), rx: r || undefined, fill: body, ...line }))
    // The title strip, its own colour, along the top or down the left.
    const strip = across ? { x, y, w, h: Math.min(start, h) } : { x, y, w: Math.min(start, w), h }
    if (fill !== 'none') {
      g.children.push(el('path', { d: stripPath(strip, r, across), fill, stroke: 'none' }))
    }
    const t = label(cell, strip, !across)
    if (t) g.children.push(t)
    return g
  }
  const shape = 'ellipse' in s || s.shape === 'ellipse' ? 'ellipse' : 'rhombus' in s || s.shape === 'rhombus' ? 'rhombus' : 'rect'
  if (!(isText && fill === 'none' && line.stroke === 'none')) {
    if (shape === 'ellipse') g.children.push(el('ellipse', { cx: n(x + w / 2), cy: n(y + h / 2), rx: n(w / 2), ry: n(h / 2), fill, ...line }))
    else if (shape === 'rhombus') g.children.push(el('polygon', { points: `${n(x + w / 2)},${n(y)} ${n(x + w)},${n(y + h / 2)} ${n(x + w / 2)},${n(y + h)} ${n(x)},${n(y + h / 2)}`, fill, ...line }))
    else {
      const r = radius(s, w, h)
      g.children.push(el('rect', { x: n(x), y: n(y), width: n(w), height: n(h), rx: r || undefined, fill, ...line }))
    }
  }
  const t = label(cell, { x, y, w, h })
  if (t) g.children.push(t)
  return g
}

/** A swimlane's title strip: rounded on the outside corners only. */
function stripPath(b: { x: number; y: number; w: number; h: number }, r: number, across: boolean): string {
  const { x, y, w, h } = b
  const q = Math.min(r, w / 2, h / 2)
  if (across) return `M${n(x)},${n(y + h)} L${n(x)},${n(y + q)} Q${n(x)},${n(y)} ${n(x + q)},${n(y)} L${n(x + w - q)},${n(y)} Q${n(x + w)},${n(y)} ${n(x + w)},${n(y + q)} L${n(x + w)},${n(y + h)} Z`
  return `M${n(x + w)},${n(y)} L${n(x + q)},${n(y)} Q${n(x)},${n(y)} ${n(x)},${n(y + q)} L${n(x)},${n(y + h - q)} Q${n(x)},${n(y + h)} ${n(x + q)},${n(y + h)} L${n(x + w)},${n(y + h)} Z`
}

interface Box {
  x: number
  y: number
  w: number
  h: number
}

const centre = (b: Box): Point => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 })

/** Where a line from inside a box towards a point leaves it. */
function border(b: Box, towards: Point): Point {
  const c = centre(b)
  const dx = towards.x - c.x
  const dy = towards.y - c.y
  if (dx === 0 && dy === 0) return c
  const sx = dx === 0 ? Number.POSITIVE_INFINITY : b.w / 2 / Math.abs(dx)
  const sy = dy === 0 ? Number.POSITIVE_INFINITY : b.h / 2 / Math.abs(dy)
  const s = Math.min(sx, sy)
  return { x: c.x + dx * s, y: c.y + dy * s }
}

/** A fixed point on a box (exitX/exitY, entryX/entryY), and the way out of it. */
function fixed(b: Box, fx: number, fy: number): { at: Point; dir: 'h' | 'v' } {
  const at = { x: b.x + fx * b.w, y: b.y + fy * b.h }
  const dir = fx === 0 || fx === 1 ? 'h' : 'v'
  return { at, dir }
}

/** An edge's corners: through its points, or orthogonal between its ends. */
export function route(cell: Cell, model: Model): Point[] {
  const s = cell.style
  const box = (id: string | undefined): Box | undefined => {
    const c = id ? model.byId.get(id) : undefined
    return c && c.vertex ? { x: c.x, y: c.y, w: c.w, h: c.h } : undefined
  }
  const src = box(cell.source)
  const dst = box(cell.target)
  const exit = src && s.exitX !== undefined && s.exitY !== undefined ? fixed(src, style(s, 'exitX', 0.5), style(s, 'exitY', 0.5)) : undefined
  const entry = dst && s.entryX !== undefined && s.entryY !== undefined ? fixed(dst, style(s, 'entryX', 0.5), style(s, 'entryY', 0.5)) : undefined
  const mid = cell.points
  const first = mid[0]
  const last = mid[mid.length - 1]
  let a = exit?.at ?? cell.sourcePoint ?? (src ? centre(src) : undefined)
  let b = entry?.at ?? cell.targetPoint ?? (dst ? centre(dst) : undefined)
  if (!a || !b) return []
  const orthogonal = s.edgeStyle === 'orthogonalEdgeStyle' || s.edgeStyle === 'elbowEdgeStyle'
  if (mid.length > 0) {
    if (src && !exit) a = border(src, first!)
    if (dst && !entry) b = border(dst, last!)
    if (orthogonal) return orthogonalThrough([a, ...mid, b])
    return [a, ...mid, b]
  }
  if (!orthogonal) {
    if (src && !exit) a = border(src, b)
    if (dst && !entry) b = border(dst, a)
    return [a, b]
  }
  // Orthogonal with no points: leave and enter by the sides that face each other.
  let dirA = exit?.dir
  let dirB = entry?.dir
  if (src && dst && !exit && !entry) {
    const gapY = Math.max(dst.y - (src.y + src.h), src.y - (dst.y + dst.h))
    const gapX = Math.max(dst.x - (src.x + src.w), src.x - (dst.x + dst.w))
    // Boxes in rows of their own (most drawings are layered top to bottom): up and down.
    const vertical = gapY > 0 || gapY >= gapX
    dirA = dirB = vertical ? 'v' : 'h'
    const down = centre(dst).y > centre(src).y
    const rightward = centre(dst).x > centre(src).x
    // Where the boxes overlap side to side, the line goes straight across.
    if (vertical) {
      const lo = Math.max(src.x, dst.x)
      const hi = Math.min(src.x + src.w, dst.x + dst.w)
      const x = hi > lo ? (lo + hi) / 2 : undefined
      a = { x: x ?? centre(src).x, y: down ? src.y + src.h : src.y }
      b = { x: x ?? centre(dst).x, y: down ? dst.y : dst.y + dst.h }
    } else {
      const lo = Math.max(src.y, dst.y)
      const hi = Math.min(src.y + src.h, dst.y + dst.h)
      const y = hi > lo ? (lo + hi) / 2 : undefined
      a = { x: rightward ? src.x + src.w : src.x, y: y ?? centre(src).y }
      b = { x: rightward ? dst.x : dst.x + dst.w, y: y ?? centre(dst).y }
    }
  } else {
    if (src && !exit) a = border(src, b)
    if (dst && !entry) b = border(dst, a)
    dirA ??= Math.abs(b.y - a.y) > Math.abs(b.x - a.x) ? 'v' : 'h'
    dirB ??= dirA
  }
  if (a.x === b.x || a.y === b.y) return [a, b]
  if (dirA === 'v' && dirB === 'v') {
    const my = (a.y + b.y) / 2
    return [a, { x: a.x, y: my }, { x: b.x, y: my }, b]
  }
  if (dirA === 'h' && dirB === 'h') {
    const mx = (a.x + b.x) / 2
    return [a, { x: mx, y: a.y }, { x: mx, y: b.y }, b]
  }
  return dirA === 'v' ? [a, { x: a.x, y: b.y }, b] : [a, { x: b.x, y: a.y }, b]
}

/** Between points given, corners added where two are not in line. */
function orthogonalThrough(points: Point[]): Point[] {
  const out: Point[] = [points[0]!]
  for (const p of points.slice(1)) {
    const q = out[out.length - 1]!
    if (q.x !== p.x && q.y !== p.y) out.push({ x: p.x, y: q.y })
    out.push(p)
  }
  return out
}

function arrow(tip: Point, from: Point, colourOf: string, width: number): XmlElement {
  const dx = tip.x - from.x
  const dy = tip.y - from.y
  const len = Math.hypot(dx, dy) || 1
  const ux = dx / len
  const uy = dy / len
  const size = 6 + width * 1.5
  const back = { x: tip.x - ux * size, y: tip.y - uy * size }
  const side = size * 0.45
  const p1 = { x: back.x - uy * side, y: back.y + ux * side }
  const p2 = { x: back.x + uy * side, y: back.y - ux * side }
  return el('path', { d: `M${n(tip.x)},${n(tip.y)} L${n(p1.x)},${n(p1.y)} L${n(p2.x)},${n(p2.y)} Z`, fill: colourOf, stroke: colourOf, 'stroke-width': 1 })
}

function edge(cell: Cell, model: Model): XmlElement {
  const s = cell.style
  const g = el('g', { 'data-cell-id': cell.id })
  const points = route(cell, model)
  if (points.length < 2) return g
  const line = stroke(s, '#000000')
  const colourOf = String(line.stroke)
  const width = Number(line['stroke-width'])
  const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${n(p.x)},${n(p.y)}`).join(' ')
  g.children.push(el('path', { d, fill: 'none', ...line }))
  // Wider than it looks, to click on.
  g.children.push(el('path', { d, fill: 'none', stroke: 'transparent', 'stroke-width': 12, 'pointer-events': 'stroke' }))
  const end = s.endArrow ?? 'classic'
  if (end !== 'none' && colourOf !== 'none') g.children.push(arrow(points[points.length - 1]!, points[points.length - 2]!, colourOf, width))
  if (s.startArrow && s.startArrow !== 'none' && colourOf !== 'none') g.children.push(arrow(points[0]!, points[1]!, colourOf, width))
  // A label on the line: at the middle of its middle segment, on its own background.
  const lines = labelRuns(cell)
  if (lines.length > 0) {
    const k = Math.floor((points.length - 1) / 2)
    const p = points[k]!
    const q = points[k + 1]!
    const size = style(s, 'fontSize', 11)
    const w = Math.max(...lines.map((l) => l.reduce((sum, r) => sum + r.text.length, 0))) * size * 0.58 + 6
    const h = lines.length * size * 1.2 + 4
    const at = { x: (p.x + q.x) / 2 - w / 2, y: (p.y + q.y) / 2 - h / 2 }
    const bg = colour(s.labelBackgroundColor, '#FFFFFF')
    if (bg !== 'none') g.children.push(el('rect', { x: n(at.x), y: n(at.y), width: n(w), height: n(h), fill: bg, stroke: 'none' }))
    const t = label({ ...cell, style: { ...s, whiteSpace: '' } }, { x: at.x, y: at.y, w, h })
    if (t) g.children.push(t)
  }
  return g
}

/** The whole page's extent, with a margin. */
function bounds(model: Model): Box {
  let x0 = Number.POSITIVE_INFINITY
  let y0 = Number.POSITIVE_INFINITY
  let x1 = Number.NEGATIVE_INFINITY
  let y1 = Number.NEGATIVE_INFINITY
  const take = (p: Point) => {
    x0 = Math.min(x0, p.x)
    y0 = Math.min(y0, p.y)
    x1 = Math.max(x1, p.x)
    y1 = Math.max(y1, p.y)
  }
  for (const c of model.cells) {
    if (c.vertex && (c.w > 0 || c.h > 0)) {
      take({ x: c.x, y: c.y })
      take({ x: c.x + c.w, y: c.y + c.h })
    } else if (c.edge) {
      for (const p of route(c, model)) take(p)
    }
  }
  if (!Number.isFinite(x0)) return { x: 0, y: 0, w: 100, h: 100 }
  const m = 10
  return { x: x0 - m, y: y0 - m, w: x1 - x0 + 2 * m, h: y1 - y0 + 2 * m }
}

/** The drawing as an SVG element. */
export function renderModel(model: Model): XmlElement {
  const b = bounds(model)
  const svg = el('svg', { xmlns: 'http://www.w3.org/2000/svg', viewBox: `${n(b.x)} ${n(b.y)} ${n(b.w)} ${n(b.h)}`, width: n(b.w), height: n(b.h) })
  if (model.background) {
    const bg = colour(model.background, 'none')
    if (bg !== 'none') svg.children.push(el('rect', { x: n(b.x), y: n(b.y), width: n(b.w), height: n(b.h), fill: bg }))
  }
  for (const cell of model.cells) {
    // A vertex on a line (its label) is not placed from the line here: left out.
    const parent = model.byId.get(cell.parent)
    if (parent?.edge) continue
    if (cell.vertex) svg.children.push(vertex(cell))
    else if (cell.edge) svg.children.push(edge(cell, model))
  }
  return svg
}
