// An SVG that draw.io exported, made safe to put in a page: only the
// elements, attributes and CSS of a drawing are kept, from a list. No
// script, no handler, no link out and no picture but one inside the file
// (data:image/...). Its ids are renamed, so they meet none of the page's,
// and what refers to them follows. Labels draw.io wrote as HTML (in a
// foreignObject) keep a short list of HTML; the pictures draw.io adds
// beside them for viewers without HTML are left out: they are most of the
// file's size.

import { type XmlElement, type XmlNode, XmlError, attr } from './xml.ts'

const SVG_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text', 'tspan', 'title', 'desc', 'switch',
  'clipPath', 'linearGradient', 'radialGradient', 'stop', 'image', 'foreignObject', 'marker', 'symbol',
  'filter', 'feGaussianBlur', 'feOffset', 'feFlood', 'feComposite', 'feMerge', 'feMergeNode', 'feColorMatrix', 'feBlend', 'feDropShadow',
])
const HTML_ELEMENTS = new Set([
  'div', 'span', 'b', 'i', 'u', 'br', 'font', 'p', 'strong', 'em', 'sub', 'sup', 'ul', 'ol', 'li', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'pre', 'code', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 's', 'strike', 'small', 'big',
])
/** Dropped with all they hold; anything else not listed is dropped but what it holds is kept. */
const DROP_WHOLE = new Set(['script', 'style', 'iframe', 'object', 'embed', 'use', 'animate', 'animateTransform', 'animateMotion', 'set', 'audio', 'video', 'canvas', 'form', 'input', 'button', 'textarea', 'select', 'link', 'meta', 'base', 'template', 'math', 'img', 'picture', 'source', 'frame', 'frameset', 'svg:script', 'handler', 'listener'])

const SVG_ATTRS = new Set([
  'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'width', 'height', 'd', 'points', 'transform', 'viewBox',
  'preserveAspectRatio', 'version', 'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-dasharray',
  'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'opacity', 'font-family', 'font-size', 'font-weight',
  'font-style', 'text-anchor', 'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'text-decoration', 'letter-spacing', 'word-spacing',
  'visibility', 'display', 'clip-path', 'clip-rule', 'filter', 'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform',
  'spreadMethod', 'requiredFeatures', 'pointer-events', 'style', 'id', 'data-cell-id', 'stdDeviation', 'dx', 'dy', 'flood-color',
  'flood-opacity', 'in', 'in2', 'operator', 'result', 'k1', 'k2', 'k3', 'k4', 'mode', 'values', 'type', 'filterUnits', 'primitiveUnits',
  'clipPathUnits', 'markerWidth', 'markerHeight', 'refX', 'refY', 'orient', 'markerUnits', 'marker-start', 'marker-mid', 'marker-end',
  'textLength', 'lengthAdjust', 'xml:space', 'href', 'xlink:href', 'color', 'overflow',
])
const HTML_ATTRS = new Set(['style', 'color', 'face', 'size', 'colspan', 'rowspan', 'align', 'valign'])

const CSS = new Set([
  'display', 'align-items', 'align-content', 'align-self', 'justify-content', 'justify-items', 'width', 'height', 'max-width', 'min-width',
  'max-height', 'min-height', 'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin', 'margin-top',
  'margin-right', 'margin-bottom', 'margin-left', 'box-sizing', 'font', 'font-size', 'font-family', 'font-weight', 'font-style',
  'text-align', 'color', 'line-height', 'pointer-events', 'white-space', 'word-wrap', 'overflow-wrap', 'word-break', 'overflow', 'overflow-x',
  'overflow-y', 'text-decoration', 'text-overflow', 'background-color', 'background', 'border', 'border-top', 'border-right',
  'border-bottom', 'border-left', 'border-color', 'border-width', 'border-style', 'border-radius', 'border-collapse', 'vertical-align',
  'flex', 'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'gap', 'letter-spacing', 'opacity', 'fill',
  'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-dasharray', 'color-scheme', 'text-indent', 'list-style',
  'list-style-type', 'visibility', 'text-anchor', 'dominant-baseline', 'font-variant', 'text-transform', 'writing-mode', 'transform',
  'transform-origin', 'mix-blend-mode',
])
const CSS_BAD = /url\s*\(|expression|javascript:|@|\\|<|>|\/\*|var\s*\(|attr\s*\(|image\s*\(|element\s*\(|-moz-|behavior/i

const CSS_FUNCTIONS = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'light-dark', 'calc', 'translate', 'translatex', 'translatey', 'rotate', 'scale', 'scalex', 'scaley', 'matrix', 'skewx', 'skewy'])

/** A CSS declaration list, with only what is listed and nothing that loads or escapes. */
export function cleanCss(text: string): string {
  const out: string[] = []
  // draw.io's dark colours come as var(--name, colour): the colour.
  const resolved = text.replace(/var\(\s*--[\w-]{1,60}\s*,\s*([^();]{1,60})\)/g, '$1')
  for (const part of resolved.split(';')) {
    const colon = part.indexOf(':')
    if (colon < 0) continue
    const name = part.slice(0, colon).trim().toLowerCase()
    const value = part.slice(colon + 1).trim()
    if (!CSS.has(name) || !value || value.length > 300 || CSS_BAD.test(value)) continue
    // Functions from a list only (image-set(), cross-fade() and the like load pictures), and
    // quotes only in a font's name (image-set() takes a web address as a string).
    if ([...value.matchAll(/([\w-]*)\s*\(/g)].some((m) => !CSS_FUNCTIONS.has(m[1]!.toLowerCase()))) continue
    if (/["']/.test(value) && name !== 'font-family' && name !== 'font') continue
    out.push(`${name}: ${value}`)
  }
  return out.join('; ')
}

const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp|svg\+xml)(;base64)?,[A-Za-z0-9+/=%\s,._-]*$/
const LOCAL_REF = /url\(\s*['"]?#([\w.:-]{1,100})['"]?\s*\)/g
const MAX_DATA = 2 * 1024 * 1024

const XHTML = 'http://www.w3.org/1999/xhtml'

interface Context {
  ids: Map<string, string>
  prefix: string
}

function rename(ctx: Context, id: string): string {
  let to = ctx.ids.get(id)
  if (!to) {
    to = `${ctx.prefix}${ctx.ids.size}`
    ctx.ids.set(id, to)
  }
  return to
}

function cleanAttrs(element: XmlElement, html: boolean, ctx: Context): [string, string][] {
  const out: [string, string][] = []
  for (const [name, value] of element.attrs) {
    if (html) {
      if (!HTML_ATTRS.has(name)) continue
      if (name === 'style') {
        const css = cleanCss(value)
        if (css) out.push([name, css])
      } else if (/^[\w#%., -]{0,60}$/.test(value)) out.push([name, value])
      continue
    }
    if (!SVG_ATTRS.has(name)) continue
    if (name === 'href' || name === 'xlink:href') {
      // A picture held in the file; nothing else may be referred to.
      if (element.name === 'image' && value.length <= MAX_DATA && DATA_IMAGE.test(value)) out.push(['href', value])
      continue
    }
    if (name === 'id') {
      out.push(['id', rename(ctx, value)])
      continue
    }
    if (name === 'style') {
      const css = cleanCss(value)
      if (css) out.push([name, css])
      continue
    }
    if (value.length > 100_000 || /javascript:|expression|<|\\/i.test(value)) continue
    // url() only to something of this drawing: its new name.
    if (/url\s*\(/i.test(value)) {
      const local = value.replace(LOCAL_REF, (_, id: string) => `url(#${rename(ctx, id)})`)
      if (/url\s*\(\s*(?!#)/i.test(local)) continue
      out.push([name, local])
      continue
    }
    out.push([name, value])
  }
  return out
}

function clean(node: XmlNode, html: boolean, ctx: Context): XmlNode[] {
  if (typeof node === 'string') return [node]
  const name = node.name
  const local = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name
  if (DROP_WHOLE.has(name) || DROP_WHOLE.has(local)) return []
  // A link: what it holds stays, the link goes.
  if (local === 'a') return node.children.flatMap((c) => clean(c, html, ctx))
  const allowed = html ? HTML_ELEMENTS.has(local) : SVG_ELEMENTS.has(local)
  if (!allowed) return html ? node.children.flatMap((c) => clean(c, html, ctx)) : []
  if (!html && local === 'image' && !node.attrs.some(([n, v]) => (n === 'href' || n === 'xlink:href') && DATA_IMAGE.test(v))) return []
  const inner = !html && local === 'foreignObject'
  let children = node.children.flatMap((c) => clean(c, html || inner, ctx))
  // Beside a label in HTML, draw.io's picture of it for viewers without HTML: left out.
  if (!html && local === 'switch' && children.some((c) => typeof c !== 'string' && c.name === 'foreignObject')) {
    children = children.filter((c) => typeof c === 'string' || c.name !== 'image')
  }
  const attrs = cleanAttrs(node, html, ctx)
  if (inner) {
    // The HTML inside says it is HTML, as browsers need it to.
    children = children.map((c) => (typeof c !== 'string' && !c.attrs.some(([n]) => n === 'xmlns') ? { ...c, attrs: [['xmlns', XHTML], ...c.attrs] } : c))
  }
  return [{ name: local, attrs, children }]
}

/** The drawing's own text, kept beside the picture: where its cells are found. */
export function drawingOf(svg: XmlElement): string | undefined {
  return attr(svg, 'content')
}

/**
 * An exported SVG as one that may be shown. `prefix` makes its ids unlike
 * any other's on the page.
 */
export function cleanSvg(root: XmlElement, prefix = 'nhd-'): XmlElement {
  if (root.name !== 'svg') throw new XmlError(`not an SVG (<${root.name}>)`)
  const ctx: Context = { ids: new Map(), prefix }
  const [svg] = clean(root, false, ctx) as XmlElement[]
  if (!svg) throw new XmlError('nothing of the SVG may be shown')
  svg.attrs = [['xmlns', 'http://www.w3.org/2000/svg'], ...svg.attrs.filter(([n]) => n !== 'xmlns')]
  // In the colours it was drawn in: draw.io's export would turn dark with a dark page, its labels unreadable.
  const style = svg.attrs.find(([n]) => n === 'style')?.[1] ?? ''
  const light = [...style.split(';').map((d) => d.trim()).filter((d) => d && !d.startsWith('color-scheme')), 'color-scheme: light'].join('; ')
  svg.attrs = [...svg.attrs.filter(([n]) => n !== 'style'), ['style', light]]
  return svg
}
