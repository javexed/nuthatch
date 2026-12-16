// A draw.io drawing: its cells, where they are on the page, their styles
// and the properties given to them (Edit Data). From a .drawio file, or
// from an SVG that draw.io exported with "Include a copy of my diagram"
// (the drawing is its `content`). A compressed drawing is inflated, with a
// limit. Only the first page is read.

import { inflateRawSync } from 'node:zlib'
import { type XmlElement, XmlError, attr, elements, parseXml, textOf } from './xml.ts'

export interface Point {
  x: number
  y: number
}

export interface Cell {
  id: string
  parent: string
  /** The label as written: HTML when the style says html=1. */
  value: string
  style: Record<string, string>
  vertex: boolean
  edge: boolean
  source?: string
  target?: string
  /** On the page: the containers it is in are added. */
  x: number
  y: number
  w: number
  h: number
  points: Point[]
  sourcePoint?: Point
  targetPoint?: Point
  /** Properties from Edit Data, but the label. */
  props: Record<string, string>
}

export interface Model {
  cells: Cell[]
  byId: Map<string, Cell>
  /** The page's background, when it has one. */
  background?: string
}

const MAX_INFLATED = 4 * 1024 * 1024
// A label longer is cut: more is never shown, and costs every time it is drawn.
const MAX_LABEL = 4000
const MAX_CELLS = 5000

export function parseStyle(style: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (style ?? '').split(';')) {
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq < 0) out[part] = '1'
    else out[part.slice(0, eq)] = part.slice(eq + 1)
  }
  return out
}

function num(value: string | undefined, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function point(element: XmlElement | undefined): Point | undefined {
  return element ? { x: num(attr(element, 'x')), y: num(attr(element, 'y')) } : undefined
}

/** A compressed page: base64 of raw deflate of the URI-encoded XML. */
function inflate(text: string): string {
  const bytes = Buffer.from(text.trim(), 'base64')
  if (bytes.length === 0) throw new XmlError('an empty page')
  let out: Buffer
  try {
    out = inflateRawSync(bytes, { maxOutputLength: MAX_INFLATED })
  } catch {
    throw new XmlError('a compressed page that does not inflate, or inflates too large')
  }
  try {
    return decodeURIComponent(out.toString('latin1'))
  } catch {
    throw new XmlError('a compressed page that is not URI-encoded')
  }
}

/** The graph model of a .drawio file's first page, or of a bare mxGraphModel. */
export function graphModel(root: XmlElement): XmlElement {
  if (root.name === 'mxGraphModel') return root
  if (root.name !== 'mxfile') throw new XmlError(`not a draw.io drawing (<${root.name}>)`)
  const page = elements(root, 'diagram')[0]
  if (!page) throw new XmlError('a draw.io file without a page')
  const model = elements(page, 'mxGraphModel')[0]
  if (model) return model
  return graphModel(parseXml(inflate(textOf(page))))
}

/** The cells of a graph model, placed on the page. */
export function readModel(model: XmlElement): Model {
  const root = elements(model, 'root')[0]
  if (!root) throw new XmlError('a graph model without a root')
  const cells: Cell[] = []
  for (const child of elements(root)) {
    // A cell with properties is an <object> (or <UserObject>) around its mxCell.
    let cell = child
    let props: Record<string, string> = {}
    let id = attr(child, 'id')
    let value = attr(child, 'value') ?? ''
    if (child.name === 'object' || child.name === 'UserObject') {
      const inner = elements(child, 'mxCell')[0]
      if (!inner) continue
      cell = inner
      value = attr(child, 'label') ?? ''
      props = Object.fromEntries(child.attrs.filter(([n]) => n !== 'id' && n !== 'label' && n !== 'placeholders'))
    } else if (child.name !== 'mxCell') continue
    if (id === undefined) continue
    if (cells.length >= MAX_CELLS) throw new XmlError(`more than ${MAX_CELLS} cells`)
    const geo = elements(cell, 'mxGeometry')[0]
    const array = geo ? elements(geo, 'Array').find((a) => attr(a, 'as') === 'points') : undefined
    const named = (as: string) => (geo ? elements(geo, 'mxPoint').find((p) => attr(p, 'as') === as) : undefined)
    cells.push({
      id,
      parent: attr(cell, 'parent') ?? '',
      value: value.slice(0, MAX_LABEL),
      style: parseStyle(attr(cell, 'style')),
      vertex: attr(cell, 'vertex') === '1',
      edge: attr(cell, 'edge') === '1',
      source: attr(cell, 'source'),
      target: attr(cell, 'target'),
      x: num(geo && attr(geo, 'x')),
      y: num(geo && attr(geo, 'y')),
      w: num(geo && attr(geo, 'width')),
      h: num(geo && attr(geo, 'height')),
      points: array ? elements(array, 'mxPoint').map((p) => point(p)!) : [],
      sourcePoint: point(named('sourcePoint')),
      targetPoint: point(named('targetPoint')),
      props,
    })
  }
  const byId = new Map(cells.map((c) => [c.id, c]))
  // Inside a container, a cell's place is the container's plus its own; so
  // are an edge's points. Parents first: a parent is placed before its children.
  const placed = new Map<string, Point>()
  const offset = (id: string, depth = 0): Point => {
    const known = placed.get(id)
    if (known) return known
    const cell = byId.get(id)
    let at: Point = { x: 0, y: 0 }
    if (cell && cell.vertex && depth < 64) {
      const up = offset(cell.parent, depth + 1)
      at = { x: up.x + cell.x, y: up.y + cell.y }
    }
    placed.set(id, at)
    return at
  }
  // Every offset first, from the places as written; then the cells move.
  const ups = cells.map((cell) => offset(cell.parent))
  for (const [n, cell] of cells.entries()) {
    const up = ups[n]!
    if (up.x === 0 && up.y === 0) continue
    if (cell.vertex) {
      cell.x += up.x
      cell.y += up.y
    } else if (cell.edge) {
      const move = (p: Point) => ({ x: p.x + up.x, y: p.y + up.y })
      cell.points = cell.points.map(move)
      if (cell.sourcePoint) cell.sourcePoint = move(cell.sourcePoint)
      if (cell.targetPoint) cell.targetPoint = move(cell.targetPoint)
    }
  }
  const background = attr(model, 'background')
  return { cells, byId, ...(background && background !== 'none' ? { background } : {}) }
}

const ENTITIES: Record<string, string> = { nbsp: ' ', lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' }

/**
 * Text with its tags taken out, in one pass: whatever is between < and >,
 * nested too, goes; a < that is never closed stays, with what follows it.
 */
function withoutTags(html: string): string {
  let out = ''
  let depth = 0
  let open = 0
  for (let i = 0; i < html.length; i++) {
    const ch = html[i]!
    if (ch === '<') {
      if (depth === 0) open = i
      depth++
    } else if (ch === '>' && depth > 0) depth--
    else if (depth === 0) out += ch
  }
  return depth > 0 ? out + html.slice(open) : out
}

/** A label without its HTML: lines of text (never markup: what is written out is escaped). */
export function labelLines(cell: Cell): string[] {
  let text = cell.value
  if (cell.style.html === '1') {
    text = withoutTags(text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(div|p|li|h\d)>/gi, '\n'))
      // Entities in one pass, so that &amp;lt; is "&lt;", not "<".
      .replace(/&(nbsp|lt|gt|quot|#39|amp);/g, (_, e: string) => ENTITIES[e]!)
  }
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
}
