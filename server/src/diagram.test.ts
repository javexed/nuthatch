import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { buildApp } from './app.ts'
import { Limiter } from './auth.ts'
import type { Backend } from './backend.ts'
import { keptDrawing } from './dashboards.ts'
import { type Cell, graphModel, labelLines, readModel } from './diagram/drawio.ts'
import { applyStates, bindingsOf, formatOf, parseBinding, prepare, statesFrom } from './diagram/live.ts'
import { renderModel, route } from './diagram/render.ts'
import { cleanCss, cleanSvg } from './diagram/svg.ts'
import { XmlError, attr, parseXml, serialize } from './diagram/xml.ts'
import { Events } from './events.ts'
import { RolesConfig } from './policy.ts'
import { Store } from './store.ts'

/** A drawing of two boxes in a container, joined by a line, the second with properties. */
const MODEL = `<mxGraphModel><root>
  <mxCell id="0"/><mxCell id="1" parent="0"/>
  <mxCell id="lane" value="Edge" style="swimlane;startSize=20;fillColor=#475569;" vertex="1" parent="1"><mxGeometry x="100" y="50" width="400" height="200" as="geometry"/></mxCell>
  <mxCell id="a" value="web1&lt;br&gt;192.0.2.1" style="rounded=1;html=1;" vertex="1" parent="lane"><mxGeometry x="20" y="40" width="120" height="60" as="geometry"/></mxCell>
  <object id="b" label="the database" nuthatch="db1; db1/pg:connections"><mxCell style="ellipse;" vertex="1" parent="lane"><mxGeometry x="240" y="40" width="120" height="60" as="geometry"/></mxCell></object>
  <object id="e" label="" nuthatch="db1/replication"><mxCell style="edgeStyle=orthogonalEdgeStyle;" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell></object>
</root></mxGraphModel>`
const FILE = `<mxfile><diagram id="p" name="Page-1">${MODEL}</diagram></mxfile>`

/** An SVG as draw.io exports it, with the drawing in its content. */
const exported = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 500 300" content="${MODEL.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"><g>${inner}</g></svg>`

const STATES = () =>
  statesFrom(
    [
      { name: 'web1', backend: 'site', state: 0 },
      { name: 'db1', backend: 'site', state: 0 },
    ],
    [
      { host_name: 'web1', description: 'disk', backend: 'site', state: 2 },
      { host_name: 'web1', description: 'load', backend: 'site', state: 1 },
      { host_name: 'db1', description: 'pg', backend: 'site', state: 0, perf_data: 'connections=42;80;90;0;100' },
      { host_name: 'db1', description: 'replication', backend: 'site', state: 1, plugin_output: 'lag 5 s' },
    ],
  )

describe('XML of a drawing', () => {
  it('reads elements, attributes, text, CDATA and entities', () => {
    const x = parseXml('<?xml version="1.0"?><!-- hi --><a b="1 &amp; 2" c=\'&#x41;\'>t&lt;<![CDATA[<x>]]><d/></a>')
    expect(x.name).toBe('a')
    expect(attr(x, 'b')).toBe('1 & 2')
    expect(attr(x, 'c')).toBe('A')
    expect(x.children).toEqual(['t<', '<x>', { name: 'd', attrs: [], children: [] }])
    expect(serialize(x)).toBe('<a b="1 &amp; 2" c="A">t&lt;&lt;x&gt;<d/></a>')
  })

  it('refuses what it does not read, and entities of the drawing\'s own', () => {
    for (const bad of ['<a>', '<a></b>', '<a b=1/>', '<a b="1" b="2"/>', '<a>&nbsp;</a>', '<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>', '<a/><b/>', 'text', '<a b="<"/>', '<a>&#0;</a>']) {
      expect(() => parseXml(bad), bad).toThrow(XmlError)
    }
  })

  it('has limits: depth, and a long text in one pass', () => {
    expect(() => parseXml(`${'<a>'.repeat(300)}${'</a>'.repeat(300)}`)).toThrow(/deep/)
    const start = Date.now()
    parseXml(`<a b="${'x'.repeat(2_000_000)}">${'&amp;'.repeat(200_000)}</a>`)
    expect(Date.now() - start).toBeLessThan(2000)
  })
})

describe('a draw.io drawing', () => {
  it('places cells inside their containers, nested ones too', () => {
    const nested = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
      <mxCell id="p" vertex="1" parent="1" style="swimlane;"><mxGeometry x="100" y="100" width="500" height="500" as="geometry"/></mxCell>
      <mxCell id="q" vertex="1" parent="p" style="swimlane;"><mxGeometry x="10" y="20" width="300" height="300" as="geometry"/></mxCell>
      <mxCell id="r" vertex="1" parent="q"><mxGeometry x="1" y="2" width="30" height="30" as="geometry"/></mxCell>
      <mxCell id="s" edge="1" parent="q"><mxGeometry as="geometry"><Array as="points"><mxPoint x="5" y="5"/></Array></mxGeometry></mxCell>
    </root></mxGraphModel>`
    const m = readModel(parseXml(nested))
    expect(['p', 'q', 'r'].map((id) => [m.byId.get(id)!.x, m.byId.get(id)!.y])).toEqual([[100, 100], [110, 120], [111, 122]])
    expect(m.byId.get('s')!.points).toEqual([{ x: 115, y: 125 }])
  })

  it('reads a compressed page, and properties given with Edit Data', () => {
    const packed = deflateRawSync(Buffer.from(encodeURIComponent(MODEL))).toString('base64')
    const m = readModel(graphModel(parseXml(`<mxfile><diagram id="p">${packed}</diagram></mxfile>`)))
    expect(m.byId.get('b')!.props).toEqual({ nuthatch: 'db1; db1/pg:connections' })
    expect(m.byId.get('b')!.value).toBe('the database')
    expect(labelLines(m.byId.get('a')!)).toEqual(['web1', '192.0.2.1'])
    // A page that inflates beyond the limit is refused, not read.
    const bomb = deflateRawSync(Buffer.alloc(20 * 1024 * 1024, 0x41)).toString('base64')
    expect(() => graphModel(parseXml(`<mxfile><diagram id="p">${bomb}</diagram></mxfile>`))).toThrow(XmlError)
  })

  it('takes the tags out of a label in one pass, nested ones too', () => {
    const lines = (value: string) => labelLines({ value, style: { html: '1' } } as unknown as Cell)
    expect(lines('<b>web1</b><br>a &amp;lt; b')).toEqual(['web1', 'a &lt; b'])
    expect(lines('<scr<script>ipt>x</scr</script>ipt>')).toEqual(['x'])
    expect(lines('<div>a &lt; b</div><div>c<d</div>')).toEqual(['a < b', 'c<d'])
    expect(lines('1 &gt; 0 > -1')).toEqual(['1 > 0 > -1'])
  })

  it('is drawn from numbers and text: a label is text, a colour only a colour', () => {
    const evil = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
      <mxCell id="x" value="&lt;img src=x onerror=alert(1)&gt;&lt;script&gt;alert(2)&lt;/script&gt;hi" style="html=1;fillColor=url(javascript:alert(3));fontFamily=&quot;&gt;&lt;script&gt;" vertex="1" parent="1"><mxGeometry x="0" y="0" width="80" height="40" as="geometry"/></mxCell>
      <mxCell id="y" value="&lt;script&gt;" style="" vertex="1" parent="1"><mxGeometry x="0" y="50" width="80" height="40" as="geometry"/></mxCell>
    </root></mxGraphModel>`
    const out = serialize(renderModel(readModel(parseXml(evil))))
    expect(out).not.toMatch(/<script|<img|onerror|javascript/)
    expect(out).toContain('&lt;script&gt;')
    expect(out).toContain('fill="#FFFFFF"')
    expect(out).toContain('data-cell-id="x"')
  })

  it('draws an orthogonal line between the facing sides', () => {
    const m = readModel(parseXml(MODEL))
    const points = route(m.byId.get('e')!, m)
    // The boxes overlap top to bottom: straight across, from a's right side to b's left.
    expect(points).toEqual([{ x: 240, y: 120 }, { x: 340, y: 120 }])
  })
})

describe('an exported SVG, made safe', () => {
  const clean = (inner: string) => serialize(cleanSvg(parseXml(exported(inner))))

  it('keeps the drawing and drops what runs, loads or links', () => {
    const out = clean(`
      <script>alert(1)</script>
      <rect x="1" y="2" width="3" height="4" fill="#fff" onclick="alert(2)" onload="x" style="fill:red;background:url(http://evil/x)"/>
      <a href="javascript:alert(3)"><rect x="5" y="5" width="5" height="5"/></a>
      <image href="http://evil/track.png" width="1" height="1"/>
      <image xlink:href="data:image/png;base64,iVBORw0KGgo=" width="1" height="1"/>
      <use href="#x"/><animate attributeName="href" to="javascript:alert(4)"/>
      <foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" style="color:red;position:fixed;top:0"><b>ok</b><script>alert(5)</script><iframe src="x"/><img src="x" onerror="alert(6)"/><span onmouseover="x">s</span></div></foreignObject>
      <style>@import url(http://evil)</style>`)
    expect(out).not.toMatch(/script|onclick|onload|onerror|onmouseover|javascript|evil|<use|<animate|<iframe|<img|position|@import|<a /)
    expect(out).toContain('<rect x="5" y="5" width="5" height="5"/>')
    expect(out).toContain('href="data:image/png;base64,iVBORw0KGgo="')
    expect(out).toContain('<div xmlns="http://www.w3.org/1999/xhtml" style="color: red"><b>ok</b><span>s</span></div>')
    expect(out).toContain('style="fill: red"')
  })

  it('renames ids, and what refers to them follows; no reference out', () => {
    const out = clean(`<defs><clipPath id="window"><rect width="1" height="1"/></clipPath></defs><rect clip-path="url(#window)" filter="url(http://evil/f)" width="1" height="1"/>`)
    expect(out).toContain('<clipPath id="nhd-0">')
    expect(out).toContain('clip-path="url(#nhd-0)"')
    expect(out).not.toContain('evil')
    expect(out).not.toContain('id="window"')
  })

  it('leaves out draw.io\'s pictures of labels beside their HTML', () => {
    const out = clean(`<switch><foreignObject width="1" height="1"><div xmlns="http://www.w3.org/1999/xhtml">label</div></foreignObject><image href="data:image/png;base64,AAAA" width="1" height="1"/></switch>`)
    expect(out).toContain('label')
    expect(out).not.toContain('data:image/png')
  })

  it('keeps CSS from a list', () => {
    expect(cleanCss('color: red; position: fixed; width: expression(alert(1)); background: url(x); font-size: 12px; behavior: x')).toBe('color: red; font-size: 12px')
  })

  it('is shown in the colours it was drawn in, as draw.io wrote them for a light page', () => {
    expect(cleanCss('background-color: light-dark(#ffffff, var(--ge-dark-color, #121212)); color: var(--x, red)')).toBe('background-color: light-dark(#ffffff, #121212); color: red')
    const svg = cleanSvg(parseXml(exported('<rect width="1" height="1"/>').replace('<svg ', '<svg style="background: #fff; color-scheme: light dark;" ')))
    expect(attr(svg, 'style')).toBe('background: #fff; color-scheme: light')
  })
})

describe('the states on a drawing', () => {
  it('binds by a property, or by a host\'s name in the label', () => {
    expect(parseBinding('db1')).toEqual({ host: 'db1' })
    expect(parseBinding('db1/pg')).toEqual({ host: 'db1', service: 'pg' })
    expect(parseBinding('db1/pg:connections')).toEqual({ host: 'db1', service: 'pg', label: 'connections' })
    expect(parseBinding('db1/HTTP /health:time')).toEqual({ host: 'db1', service: 'HTTP /health', label: 'time' })
    const m = readModel(parseXml(MODEL))
    expect(Object.fromEntries(bindingsOf(m, ['web1', 'db1']))).toEqual({
      a: [{ host: 'web1' }],
      b: [{ host: 'db1' }, { host: 'db1', service: 'pg', label: 'connections' }],
      e: [{ host: 'db1', service: 'replication' }],
    })
  })

  for (const format of ['drawio', 'svg'] as const) {
    it(`colours, marks, numbers and links shapes (${format})`, () => {
      const text = format === 'drawio' ? FILE : exported('<g data-cell-id="a"><rect x="120" y="90" width="120" height="60" rx="9"/></g><g data-cell-id="b"><ellipse cx="400" cy="120" rx="60" ry="30"/></g><g data-cell-id="e"><path d="M 240 120 L 340 120" stroke="#000" fill="none" style="stroke: light-dark(#000, #fff); stroke-width: 2"/><path d="M 240 120 L 340 120" stroke="transparent" stroke-width="9" fill="none" pointer-events="stroke"/></g>')
      expect(formatOf(text)).toBe(format)
      const p = prepare(text)
      const summary = applyStates(p, bindingsOf(p.model, ['web1', 'db1']), STATES())
      const out = serialize(p.svg)
      expect(summary).toEqual({ worst: 1, bound: 3, missing: [] })
      // web1 is up with a critical and a warning service: OK outline, a mark of 2 in the critical colour.
      expect(out).toMatch(/data-cell-id="a"[^>]*>.*?nh-state nh-ok/s)
      expect(out).toContain('data-nh-href="/host/site/web1"')
      expect(out).toMatch(/<circle[^>]*fill="var\(--critical, #c0392b\)"[^>]*\/><text[^>]*>2<\/text>/)
      // db1's number, which has no unit: it says what it counts.
      expect(out).toContain('>42 connections</text>')
      // The line takes the warning colour, and leads to the service.
      expect(out).toMatch(/data-cell-id="e"[^>]*>.*?stroke="var\(--warning, #9a6a12\)"/s)
      expect(out).toContain('data-nh-href="/service/site/db1/replication"')
      expect(out).toContain('db1 / replication: Warning · lag 5 s')
      if (format === 'svg') expect(out).toContain('<path d="M 240 120 L 340 120" stroke="var(--warning, #9a6a12)" fill="none" stroke-width="2.5"/>')
      // draw.io's unseen line to click on stays unseen.
      expect(out).not.toMatch(/stroke="var[^"]*"[^>]*pointer-events="stroke"/)
    })
  }

  it('writes several numbers side by side, a count in its own words', () => {
    const p = prepare(FILE.replace('nuthatch="db1; db1/pg:connections"', 'nuthatch="db1; db1/pg:used; db1/pg:clients; db1/pg:connections"'))
    const states = statesFrom([{ name: 'db1', backend: 'site', state: 0 }], [
      { host_name: 'db1', description: 'pg', backend: 'site', state: 0, perf_data: 'used=80.8%;85;95 clients=1 connections=3' },
    ])
    applyStates(p, bindingsOf(p.model, []), states)
    const out = serialize(p.svg)
    expect(out).toContain('>80.8%</text>')
    expect(out).toContain('>1 client</text>')
    expect(out).toContain('>3 connections</text>')
    // Only a word is made singular: "1 commits/s" stays, as would "1 class".
    const one = prepare(FILE.replace('nuthatch="db1; db1/pg:connections"', 'nuthatch="db1; db1/pg:commits/s; db1/pg:class"'))
    applyStates(one, bindingsOf(one.model, []), statesFrom([{ name: 'db1', backend: 'site', state: 0 }], [
      { host_name: 'db1', description: 'pg', backend: 'site', state: 0, perf_data: 'commits/s=1 class=1' },
    ]))
    expect(serialize(one.svg)).toContain('>1 commits/s</text>')
    expect(serialize(one.svg)).toContain('>1 class</text>')
    // Along the bottom while they fit, in the order given; another row above when not. The shape
    // is 120 wide at x 340: "1 client" and "80.8%" share a row, "3 connections" has its own.
    const pills = [...out.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="16"/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]) }))
    expect(pills).toHaveLength(3)
    const [connections, clients, used] = pills as [(typeof pills)[0], (typeof pills)[0], (typeof pills)[0]]
    expect(clients.y).toBe(used.y)
    expect(used.x + used.w).toBeLessThanOrEqual(clients.x)
    expect(clients.y).toBeLessThan(connections.y)
    for (const r of pills) {
      expect(r.x).toBeGreaterThanOrEqual(344)
      expect(r.x + r.w).toBeLessThanOrEqual(456)
    }
  })

  it('says what it does not find, and links to a base when asked', () => {
    const p = prepare(FILE)
    const summary = applyStates(p, bindingsOf(p.model, ['web1']), statesFrom([{ name: 'web1', backend: 'site', state: 1 }], []), { base: 'https://nuthatch.example' })
    expect(summary.worst).toBe(2)
    expect(summary.missing).toEqual(['db1: not found', 'db1 / replication: not found'])
    expect(serialize(p.svg)).toContain('<a href="https://nuthatch.example/host/site/web1" target="_top">')
  })
})

describe('a drawing as kept', () => {
  it('keeps a .drawio file as it is, and an SVG made safe with its drawing', () => {
    expect(keptDrawing(FILE)).toBe(FILE)
    expect(keptDrawing('')).toBe('')
    const kept = keptDrawing(exported('<script>x</script><rect width="1" height="1"/>'))
    expect(kept).not.toContain('<script')
    expect(kept).toContain('content="&lt;mxGraphModel&gt;')
    expect(prepare(kept).model.cells.length).toBe(6)
  })

  it('refuses one that cannot be read, or an SVG without its drawing', () => {
    expect(() => keptDrawing('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>')).toThrow(/Include a copy/)
    expect(() => keptDrawing('<mxfile><nope/></mxfile>')).toThrow(/cannot be read/)
    expect(() => keptDrawing('not xml')).toThrow(/cannot be read/)
  })
})

describe('what a drawing may cost, and may not carry', () => {
  const time = (f: () => unknown) => {
    const t = performance.now()
    try {
      f()
    } catch {
      // refused is fine: only the time counts
    }
    return performance.now() - t
  }
  const drawio = (cells: string) => `<mxfile><diagram><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram></mxfile>`
  const compressed = (inner: string) => `<mxfile><diagram>${deflateRawSync(Buffer.from(encodeURIComponent(inner))).toString('base64')}</diagram></mxfile>`

  it('tells a drawing by its root, whatever comes before it', () => {
    expect(time(() => keptDrawing('<!---->'.repeat(40) + '<mxfile/>'))).toBeLessThan(200)
    const sneaky = `<!--${'a'.repeat(5000)}-->` + exported('<script>alert(1)</script><a href="javascript:alert(2)"><rect width="1" height="1"/></a>')
    const kept = keptDrawing(sneaky)
    expect(kept).not.toContain('<script')
    expect(kept).not.toContain('javascript:')
    expect(formatOf(sneaky)).toBe('svg')
  })

  it('reads and draws labels in a time that grows with their length, no faster', () => {
    const lt = drawio(`<mxCell id="v" value="${'&amp;lt;'.repeat(200_000)}" style="html=1;" vertex="1" parent="1"><mxGeometry width="100" height="40" as="geometry"/></mxCell>`)
    expect(time(() => bindingsOf(prepare(lt).model, ['x']))).toBeLessThan(1500)
    const open = drawio(`<mxCell id="v" value="${'&lt;b&gt;x'.repeat(40_000)}" style="html=1;" vertex="1" parent="1"><mxGeometry width="100" height="40" as="geometry"/></mxCell>`)
    expect(time(() => keptDrawing(open))).toBeLessThan(1500)
    // A label is read up to a length.
    expect(readModel(graphModel(parseXml(lt))).cells.find((c) => c.id === 'v')!.value.length).toBeLessThanOrEqual(4000)
  })

  it('takes a DOCTYPE before the root only, and looks no further for it', () => {
    expect(() => parseXml('<a><!DOCTYPE x></a>')).toThrow(XmlError)
    expect(time(() => keptDrawing(compressed(`<mxGraphModel><root>${'<!DOCTYPE>'.repeat(300_000)}</root></mxGraphModel>`)))).toBeLessThan(1500)
  })

  it('refuses characters XML does not allow', () => {
    expect(() => parseXml('<rect fill="&#1;"/>')).toThrow(XmlError)
    expect(() => parseXml('<rect fill="\u0001"/>')).toThrow(XmlError)
    expect(() => parseXml('<t>\u0007</t>')).toThrow(XmlError)
  })

  it('loads no picture from CSS', () => {
    for (const bad of ['background: image-set("https://evil.example/a.png" 1x)', 'background: -webkit-image-set("https://evil.example/a.png" 1x)', 'list-style: cross-fade("https://evil.example/a.png", red)', 'background: src("https://evil.example/")', "color: 'x'"]) {
      expect(cleanCss(bad)).toBe('')
    }
    expect(cleanCss("font-family: 'Open Sans', Arial; color: rgb(1, 2, 3); transform: translate(1px, 2px)")).toBe("font-family: 'Open Sans', Arial; color: rgb(1, 2, 3); transform: translate(1px, 2px)")
  })
})

describe('GET /api/v1/diagram', () => {
  it('draws a dashboard\'s diagram with what the one asking may see, for a read-only token too', async () => {
    const asked: string[] = []
    const backend: Backend = {
      name: 'site',
      query: async (request) => {
        asked.push(request)
        const columns = /Columns: (.*)/.exec(request)?.[1]?.split(' ') ?? []
        const hosts = [{ name: 'web1', state: 0 }, { name: 'db1', state: 1 }]
        if (request.startsWith('GET hosts')) return hosts.map((h) => columns.map((c) => (c === 'name' ? h.name : c === 'state' ? h.state : c === 'has_been_checked' ? 1 : c === 'plugin_output' ? 'out' : 0)))
        if (request.startsWith('GET services')) return [columns.map((c) => (c === 'host_name' ? 'db1' : c === 'description' ? 'pg' : c === 'state' ? 0 : c === 'has_been_checked' ? 1 : c === 'perf_data' ? 'connections=7' : c === 'plugin_output' ? '' : 0))]
        return []
      },
      command: async () => undefined,
      enforcesAuth: async () => true,
    }
    const store = new Store(':memory:')
    const app = buildApp({ backends: [backend], store, events: new Events([]), roles: new RolesConfig({ authorized_for_all_hosts: ['ann'], authorized_for_all_services: ['ann'] }), limiter: new Limiter(), cookieSecure: false })
    const call = (token: string, method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const ann = store.newToken('ann', 'web').token
    const reader = store.newToken('ann', 'console', true).token
    const layout = { x: 0, y: 0, w: 12, h: 8 }
    const made = (await (await call(ann, 'POST', '/api/v1/dashboards', { title: 'Cluster', shared: true, widgets: [{ type: 'note', text: 'hi', layout: { x: 0, y: 0, w: 4, h: 2 } }, { type: 'diagram', drawing: FILE, name: 'cluster.drawio', layout: { ...layout, y: 2 } }] })).json()) as { id: number }

    const answer = (await (await call(reader, 'GET', `/api/v1/diagram?dashboard=${made.id}&panel=1`)).json()) as { svg: string; worst: number; bound: number; missing: string[] }
    expect(answer.worst).toBe(2)
    expect(answer.missing).toEqual(['db1 / replication: not found'])
    expect(answer.svg).toContain('data-nh-href="/host/site/web1"')
    expect(answer.svg).toContain('>7 connections</text>')
    // The engine was asked as ann, about the hosts drawn.
    expect(asked.some((a) => a.startsWith('GET hosts') && a.includes('Filter: name = web1') && a.includes('Filter: name = db1') && a.includes('Or: 2'))).toBe(true)

    // By title, the first diagram; on its own as SVG, with links to nuthatch.
    const svg = await call(reader, 'GET', `/api/v1/diagram?title=Cluster&format=svg&base=${encodeURIComponent('https://mgmt.example:7780/')}`)
    expect(svg.headers.get('content-type')).toContain('image/svg+xml')
    expect(svg.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(await svg.text()).toContain('<a href="https://mgmt.example:7780/host/site/web1" target="_top">')

    expect((await call(reader, 'GET', `/api/v1/diagram?dashboard=${made.id}&panel=0`)).status).toBe(404)
    expect((await call(reader, 'GET', '/api/v1/diagram?title=Nope')).status).toBe(404)
    expect((await call(reader, 'GET', `/api/v1/diagram?dashboard=${made.id}&base=javascript:alert(1)`)).status).toBe(400)
    // A browser's session gets no links elsewhere: base is for a token.
    const { cookie } = store.newSession('ann')
    const asSession = (q: string) => app.request(`/api/v1/diagram?dashboard=${made.id}${q}`, { headers: { Cookie: `nuthatch_session=${cookie}` } })
    expect((await asSession('')).status).toBe(200)
    expect((await asSession(`&format=svg&base=${encodeURIComponent('https://evil.example')}`)).status).toBe(400)
    // The picture is made once for each version of the dashboard, coloured afresh each time.
    const again = (await (await call(reader, 'GET', `/api/v1/diagram?dashboard=${made.id}&panel=1`)).json()) as { svg: string }
    expect(again.svg).toBe(answer.svg)
    // The token still reads only: it may not change the dashboard.
    expect((await call(reader, 'PUT', `/api/v1/dashboards/${made.id}`, { title: 'x', shared: true, widgets: [] })).status).toBe(403)
  })

  it('takes a dashboard larger than other requests, as draw.io may write a drawing', async () => {
    const store = new Store(':memory:')
    const app = buildApp({ backends: [], store, events: new Events([]), roles: new RolesConfig({}), limiter: new Limiter(), cookieSecure: false })
    const token = store.newToken('ann', 'web').token
    const big = exported(`<switch><foreignObject width="1" height="1"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject><image href="data:image/png;base64,${'A'.repeat(2_000_000)}" width="1" height="1"/></switch>`)
    const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const res = await post('/api/v1/dashboards', { title: 'Big', shared: false, widgets: [{ type: 'diagram', drawing: big, layout: { x: 0, y: 0, w: 12, h: 8 } }] })
    expect(res.status).toBe(200)
    const kept = ((await res.json()) as { widgets: { drawing: string }[] }).widgets[0]!.drawing
    expect(kept.length).toBeLessThan(5000)
    // Other requests keep the smaller limit.
    expect((await post('/api/v1/query', { table: 'hosts', columns: ['name'], headers: ['x'.repeat(1_100_000)] })).status).toBe(413)
  })
})
