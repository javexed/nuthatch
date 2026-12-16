// XML as far as a drawing needs it: elements, attributes, text and CDATA,
// the five named entities and numeric ones. A declaration, comments and
// processing instructions are skipped; a DOCTYPE is skipped too, but not
// one with an internal subset: no entity of a drawing's own is expanded.
// One pass over the text, and limits on depth and size: a drawing comes
// from whoever may change a dashboard, and is read on the server.

export interface XmlElement {
  name: string
  attrs: [name: string, value: string][]
  children: XmlNode[]
}
export type XmlNode = XmlElement | string

export class XmlError extends Error {}

const MAX_DEPTH = 256
const MAX_NODES = 200_000
const NAME = /[A-Za-z_][\w.:-]*/y
const SPACE = /\s*/y

const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }

/** A character XML 1.0 allows. */
function isChar(code: number): boolean {
  return code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)
}
// What XML 1.0 does not allow (lone surrogates aside: a JavaScript string may hold them, the output escapes nothing of them).
const NOT_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/

/** Text with its entities as the characters they stand for. */
export function unescape(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&([^;&\s]{1,10});?/g, (whole, ref: string) => {
    if (!whole.endsWith(';')) throw new XmlError('an & that is not an entity')
    if (ref in NAMED) return NAMED[ref]!
    const code = ref.startsWith('#x') ? Number.parseInt(ref.slice(2), 16) : ref.startsWith('#') ? Number.parseInt(ref.slice(1), 10) : Number.NaN
    if (!Number.isInteger(code) || !isChar(code)) throw new XmlError(`an unknown entity &${ref};`)
    return String.fromCodePoint(code)
  })
}

export function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function escapeAttr(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;').replace(/\t/g, '&#9;')
}

/** The document's root element. */
export function parseXml(text: string): XmlElement {
  let i = 0
  let nodes = 0
  const stack: XmlElement[] = []
  let root: XmlElement | null = null

  const fail = (why: string): never => {
    throw new XmlError(`${why} (at ${i})`)
  }
  const bad = NOT_CHARS.exec(text)
  if (bad) {
    i = bad.index
    fail('a character XML does not allow')
  }
  const add = (node: XmlNode) => {
    if (++nodes > MAX_NODES) fail('too many parts')
    const top = stack[stack.length - 1]
    if (top) top.children.push(node)
    else if (typeof node !== 'string') {
      if (root) fail('a second root element')
      root = node
    } else if (node.trim()) fail('text outside the root element')
  }
  const name = (): string => {
    NAME.lastIndex = i
    const m = NAME.exec(text)
    if (!m) fail('a name was expected')
    i = NAME.lastIndex
    return m![0]
  }
  const space = () => {
    SPACE.lastIndex = i
    SPACE.exec(text)
    i = SPACE.lastIndex
  }
  const skipTo = (end: string, what: string) => {
    const at = text.indexOf(end, i)
    if (at < 0) fail(`${what} is not closed`)
    i = at + end.length
  }

  while (i < text.length) {
    const lt = text.indexOf('<', i)
    if (lt < 0) {
      if (text.slice(i).trim()) add(unescape(text.slice(i)))
      break
    }
    if (lt > i) {
      const chunk = text.slice(i, lt)
      if (stack.length > 0) add(unescape(chunk))
      else if (chunk.trim()) fail('text outside the root element')
    }
    i = lt
    if (text.startsWith('<!--', i)) {
      skipTo('-->', 'a comment')
    } else if (text.startsWith('<![CDATA[', i)) {
      const at = text.indexOf(']]>', i)
      if (at < 0) fail('CDATA is not closed')
      if (stack.length === 0) fail('CDATA outside the root element')
      add(text.slice(i + 9, at))
      i = at + 3
    } else if (text.startsWith('<?', i)) {
      skipTo('?>', 'a processing instruction')
    } else if (text.startsWith('<!DOCTYPE', i) || text.startsWith('<!doctype', i)) {
      if (root || stack.length > 0) fail('a DOCTYPE after the root element began')
      const close = text.indexOf('>', i)
      if (close < 0) fail('the DOCTYPE is not closed')
      if (text.slice(i, close).includes('[')) fail('a DOCTYPE with declarations of its own')
      i = close + 1
    } else if (text.startsWith('</', i)) {
      i += 2
      const n = name()
      space()
      if (text[i] !== '>') fail('> was expected')
      i++
      const top = stack.pop()
      if (!top || top.name !== n) fail(`</${n}> does not close what is open`)
    } else {
      i++
      const element: XmlElement = { name: name(), attrs: [], children: [] }
      const seen = new Set<string>()
      for (;;) {
        const before = i
        space()
        if (text[i] === '>' || text.startsWith('/>', i)) break
        if (i === before) fail('a space was expected')
        const a = name()
        space()
        if (text[i] !== '=') fail('= was expected')
        i++
        space()
        const quote = text[i]
        if (quote !== '"' && quote !== "'") fail('a quoted value was expected')
        const end = text.indexOf(quote!, i + 1)
        if (end < 0) fail('a value is not closed')
        const raw = text.slice(i + 1, end)
        if (raw.includes('<')) fail('< in a value')
        if (seen.has(a)) fail(`${a} twice`)
        seen.add(a)
        element.attrs.push([a, unescape(raw)])
        i = end + 1
      }
      add(element)
      if (text[i] === '/') {
        i += 2
      } else {
        i++
        if (stack.length >= MAX_DEPTH) fail('nested too deep')
        stack.push(element)
      }
    }
  }
  if (stack.length > 0) fail(`<${stack[stack.length - 1]!.name}> is not closed`)
  if (!root) fail('no root element')
  return root!
}

export function attr(element: XmlElement, name: string): string | undefined {
  for (const [n, v] of element.attrs) if (n === name) return v
  return undefined
}

export function setAttr(element: XmlElement, name: string, value: string): void {
  const at = element.attrs.findIndex(([n]) => n === name)
  if (at >= 0) element.attrs[at] = [name, value]
  else element.attrs.push([name, value])
}

export function elements(element: XmlElement, name?: string): XmlElement[] {
  return element.children.filter((c): c is XmlElement => typeof c !== 'string' && (name === undefined || c.name === name))
}

export function textOf(node: XmlNode): string {
  return typeof node === 'string' ? node : node.children.map(textOf).join('')
}

/** The element as XML. Names were checked when read or are this code's own. */
export function serialize(node: XmlNode): string {
  if (typeof node === 'string') return escapeText(node)
  const attrs = node.attrs.map(([n, v]) => ` ${n}="${escapeAttr(v)}"`).join('')
  if (node.children.length === 0) return `<${node.name}${attrs}/>`
  return `<${node.name}${attrs}>${node.children.map(serialize).join('')}</${node.name}>`
}

/** An element made here. */
export function el(name: string, attrs: Record<string, string | number | undefined> = {}, children: XmlNode[] = []): XmlElement {
  return { name, attrs: Object.entries(attrs).filter((e): e is [string, string | number] => e[1] !== undefined).map(([n, v]) => [n, String(v)]), children }
}
