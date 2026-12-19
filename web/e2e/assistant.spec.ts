// The assistant: hidden until a key is set, for the users it is for; a
// question from a host's or service's page carries that page. The model
// itself is not asked: its answer is played back as the server sends it.
import { type Page, expect, test } from '@playwright/test'
import { ENGINES, fits, goTo, livestatus, login, logout, send } from './helpers'

/** Answers every question with these events, as the server's stream does. */
async function answers(page: Page, events: Record<string, unknown>[]) {
  const asked: Record<string, unknown>[] = []
  await page.route('**/api/v1/assistant', async (route) => {
    asked.push(route.request().postDataJSON() as Record<string, unknown>)
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: events.map((e) => `event: ${String(e.kind)}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    })
  })
  return asked
}

test('is offered once a key is set, and answers beside the page', async ({ page }) => {
  await login(page, 'admin')
  const open = page.getByRole('button', { name: 'Assistant' })
  // A key may be left from the other project's run: start without one.
  await goTo(page, 'Config')
  const card = page.getByRole('form', { name: 'Assistant' })
  await expect(card).toBeVisible()
  // Settings may be left from another run: on, Anthropic, no key.
  if (!(await card.getByRole('switch', { name: 'On' }).isChecked())) {
    await card.getByRole('switch', { name: 'On' }).check()
    await card.getByLabel('Who may use it').fill('admin, ops')
    await card.getByLabel('Service').selectOption('anthropic')
    await card.getByLabel('Model').fill('claude-opus-5-5')
    await card.getByLabel('API key').fill('e2e-key-not-real-0000000000')
    await card.getByRole('button', { name: 'Save' }).click()
    await expect(open).toBeVisible()
  }
  if ((await card.getByLabel('Service').inputValue()) !== 'anthropic') {
    await card.getByLabel('Service').selectOption('anthropic')
    await card.getByLabel('Model').fill('claude-opus-5-5')
    await card.getByLabel('API key').fill('e2e-key-not-real-0000000000')
    await card.getByRole('button', { name: 'Save' }).click()
  }
  if (await card.getByRole('button', { name: 'Remove key' }).isVisible()) await card.getByRole('button', { name: 'Remove key' }).click()
  await expect(card.getByRole('button', { name: 'Remove key' })).toBeHidden()
  await expect(open).toBeHidden()

  await card.getByLabel('API key').fill('e2e-key-not-real-0000000000')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(card.getByLabel('API key')).toHaveAttribute('placeholder', 'kept')
  await expect(open).toBeVisible()

  const asked = await answers(page, [
    { kind: 'tool', text: 'services: state > 0' },
    { kind: 'text', text: 'Nothing is critical.\n- ping on gw1 is fine' },
    { kind: 'done', steps: 2 },
  ])
  await open.click()
  const panel = page.getByRole('complementary', { name: 'Assistant' })
  await panel.getByLabel('Question').fill('anything wrong?')
  await panel.getByLabel('Question').press('Enter')
  await expect(panel.getByText('services: state > 0')).toBeVisible()
  await expect(panel.getByText('Nothing is critical.')).toBeVisible()
  expect(asked[0]).toEqual({ turns: [{ role: 'user', text: 'anything wrong?' }] })
  await fits(page)

  // The next question carries the conversation.
  await panel.getByLabel('Question').fill('and gw1?')
  await panel.getByRole('button', { name: 'Ask' }).click()
  await expect.poll(() => asked.length).toBe(2)
  expect((asked[1]?.turns as unknown[]).length).toBe(3)
  await panel.getByRole('button', { name: 'Close' }).click()
  await expect(panel).toBeHidden()
})

test('explains a problem from its page', async ({ page }) => {
  await login(page, 'admin')
  await goTo(page, 'Config')
  const card = page.getByRole('form', { name: 'Assistant' })
  await expect(card).toBeVisible()
  if (!(await card.getByRole('button', { name: 'Remove key' }).isVisible())) {
    await card.getByLabel('API key').fill('e2e-key-not-real-0000000000')
    await card.getByRole('button', { name: 'Save' }).click()
    await expect(card.getByRole('button', { name: 'Remove key' })).toBeVisible()
  }
  await send('checkd', `PROCESS_SERVICE_CHECK_RESULT;gw1;ping;2;CRITICAL - e2e assistant`)
  const asked = await answers(page, [
    { kind: 'text', text: 'ping on gw1 was set critical by hand.' },
    { kind: 'done', steps: 1 },
  ])
  await page.goto('/service/checkd/gw1/ping')
  const explain = page.getByRole('button', { name: 'Explain' })
  await expect(explain).toBeVisible({ timeout: 20_000 })
  await explain.click()
  const panel = page.getByRole('complementary', { name: 'Assistant' })
  await expect(panel.getByText('ping on gw1 was set critical by hand.')).toBeVisible()
  expect(asked[0]?.about).toEqual({ backend: 'checkd', host: 'gw1', service: 'ping' })
  await fits(page)
})

test('asks for what each service needs', async ({ page }) => {
  await login(page, 'admin')
  await goTo(page, 'Config')
  const card = page.getByRole('form', { name: 'Assistant' })
  // Off shows nothing more; on shows the rest.
  await expect(card.getByRole('switch', { name: 'On' })).toBeChecked()
  await card.getByRole('switch', { name: 'On' }).uncheck()
  await expect(card.getByLabel('Service')).toBeHidden()
  await expect(card.getByLabel('Who may use it')).toBeHidden()
  await card.getByRole('switch', { name: 'On' }).check()
  await expect(card.getByLabel('Who may use it')).toHaveValue(/admin/)
  await card.getByLabel('Service').selectOption('ollama')
  await expect(card.getByLabel('Address')).toHaveAttribute('placeholder', 'http://127.0.0.1:11434')
  await expect(card.getByLabel('Context')).toBeVisible()
  await expect(card.getByLabel('Effort')).toBeHidden()
  // A local model needs no key.
  await expect(card.getByLabel('API key')).not.toHaveAttribute('required', '')
  await card.getByLabel('Service').selectOption('openai')
  await expect(card.getByLabel('Context')).toBeHidden()
  await card.getByLabel('Service').selectOption('anthropic')
  await expect(card.getByLabel('Effort')).toBeVisible()
  await fits(page)
})

test('lists Ollama\'s models by use, and fetches one', async ({ page }) => {
  await login(page, 'admin')
  const details = [
    { name: 'mistral:7b', size: '7.2B', tools: true, rating: 'poor' },
    { name: 'nimble-v3:9b', size: '9B', tools: true },
    { name: 'moondream:latest', size: '1B', tools: false },
    { name: 'qwen3:8b', size: '8.2B', tools: true, rating: 'good', gpu_gb: 8 },
  ]
  // As the server: tests are kept, and given with the list.
  const tests: Record<string, unknown> = {}
  await page.route('**/api/v1/assistant/models', (route) => route.fulfill({ json: { models: details.map((d) => d.name), details, tests, suggested: [{ name: 'qwen3:14b', gpu_gb: 12 }] } }))
  await page.route('**/api/v1/assistant/test', (route) => {
    const result = { ok: false, at: 1, seconds: 9, checks: [{ question: 'hosts down', ok: true, why: '' }, { question: 'services critical', ok: false, why: 'said 3, not 2' }] }
    tests[(route.request().postDataJSON() as { model: string }).model] = result
    return route.fulfill({ json: result })
  })
  let pulled = ''
  await page.route('**/api/v1/assistant/pull', async (route) => {
    pulled = (route.request().postDataJSON() as { name: string }).name
    details.push({ name: pulled, size: '14.8B', tools: true })
    const steps = [{ kind: 'progress', status: 'pulling a1b2', total: 100, completed: 50 }, { kind: 'done' }]
    await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: steps.map((e) => `event: ${e.kind}\ndata: ${JSON.stringify(e)}\n\n`).join('') })
  })
  await goTo(page, 'Config')
  const card = page.getByRole('form', { name: 'Assistant' })
  const on = card.getByRole('switch', { name: 'On' })
  if (!(await on.isChecked())) await on.check()
  await card.getByLabel('Service').selectOption('ollama')
  const model = card.getByRole('combobox', { name: 'Model', exact: true })
  await expect(model.locator('optgroup[label="Recommended"] option')).toHaveText(['qwen3:8b · 8.2B'])
  await expect(model.locator('optgroup[label="Untested"] option')).toHaveText(['nimble-v3:9b · 9B'])
  // Tested and found poor: can be chosen, shown red.
  await expect(model.locator('optgroup[label="Poor"] option')).toHaveText(['mistral:7b · 7.2B'])
  await model.selectOption('qwen3:8b')
  await expect(card.locator('.dot.good')).toBeVisible()
  // Tried here: how it did here goes before the shipped rating.
  await model.selectOption('nimble-v3:9b')
  await card.getByRole('button', { name: 'Test' }).click()
  await expect(card.getByRole('status')).toHaveText('Wrong, 9 s an answer; services critical: said 3, not 2')
  await expect(model.locator('optgroup[label="Poor"] option')).toHaveText(['mistral:7b · 7.2B', 'nimble-v3:9b · 9B · tested here'])
  await expect(card.locator('.dot.poor')).toBeVisible()
  // One that cannot call tools is shown, but cannot be chosen.
  await expect(model.locator('optgroup[label="Without tools"] option')).toBeDisabled()
  await card.getByLabel('Get a model').fill('qwen3:14b')
  await card.getByRole('button', { name: 'Get' }).click()
  await expect(model.locator('optgroup[label="Untested"] option')).toHaveText(['qwen3:14b · 14.8B'])
  expect(pulled).toBe('qwen3:14b')
  await expect(card.getByLabel('Get a model')).toHaveValue('')
  await fits(page)
})

test('is not offered to whom it is not for', async ({ page }) => {
  await login(page, 'viewer')
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Assistant' })).toBeHidden()
  await logout(page)
  await login(page, 'ops')
  // ops may use it but not set its key; a key is set by the tests above.
  await expect(page.getByRole('button', { name: 'Assistant' })).toBeVisible()
})

/** The assistant on, with a key, as the tests before leave it or not. */
async function ready(page: Page) {
  await goTo(page, 'Config')
  const card = page.getByRole('form', { name: 'Assistant' })
  await expect(card).toBeVisible()
  if (!(await card.getByRole('button', { name: 'Remove key' }).isVisible())) {
    await card.getByLabel('API key').fill('e2e-key-not-real-0000000000')
    await card.getByRole('button', { name: 'Save' }).click()
    await expect(card.getByRole('button', { name: 'Remove key' })).toBeVisible()
  }
}

/** Opens the chat, asks, and waits for the answer to end. */
async function ask(page: Page, question: string) {
  // Closed after a page load.
  await page.getByRole('button', { name: 'Assistant' }).click()
  const panel = page.getByRole('complementary', { name: 'Assistant' })
  await panel.getByLabel('Question').fill(question)
  await panel.getByLabel('Question').press('Enter')
  await expect(panel.getByRole('button', { name: 'Ask' })).toBeVisible()
  return panel
}

for (const engine of ENGINES) {
  test(`applies an acknowledgement it proposes, as edited, on ${engine}`, async ({ page }) => {
    await login(page, 'admin')
    await ready(page)
    await send(engine, 'PROCESS_SERVICE_CHECK_RESULT;gw1;ping;2;CRITICAL - e2e card')
    await expect.poll(async () => (await livestatus(engine, 'GET services\nColumns: state acknowledged\nFilter: host_name = gw1\nFilter: description = ping'))[0]).toEqual([2, 0])
    const mark = `e2e card ${engine} ${Date.now()}`
    await answers(page, [
      { kind: 'action', action: { backend: engine, action: 'acknowledge', targets: [{ host: 'gw1', service: 'ping' }], comment: 'proposed text' } },
      { kind: 'text', text: 'Proposed an acknowledgement.' },
      { kind: 'done', steps: 2 },
    ])
    await page.goto('/')
    const panel = await ask(page, 'acknowledge gw1 ping')
    const card = panel.getByRole('group', { name: 'Acknowledge: gw1 / ping' })
    await expect(card).toBeVisible()
    await expect(card.getByLabel('Comment')).toHaveValue('proposed text')
    // Nothing is sent until it is applied.
    expect((await livestatus(engine, 'GET services\nColumns: acknowledged\nFilter: host_name = gw1\nFilter: description = ping'))[0]).toEqual([0])
    await card.getByLabel('Comment').fill(mark)
    await card.getByRole('button', { name: 'Apply' }).click()
    await expect(card.getByText('Sent')).toBeVisible()
    await expect(card.getByRole('button', { name: 'Apply' })).toBeHidden()
    await expect(card.getByLabel('Comment')).toBeDisabled()
    await fits(page)
    await expect.poll(async () => (await livestatus(engine, 'GET services\nColumns: acknowledged\nFilter: host_name = gw1\nFilter: description = ping'))[0]).toEqual([1])
    const comments = await livestatus(engine, `GET comments\nColumns: author comment\nFilter: host_name = gw1\nFilter: service_description = ping\nFilter: comment = ${mark}`)
    expect(comments).toEqual([['admin', mark]])
    const audit = (await (await page.request.get('/api/v1/audit')).json()) as { action: string; detail: string }[]
    expect(audit.some((row) => row.action === 'command' && row.detail.includes(mark) && row.detail.endsWith('(proposed by the assistant)'))).toBe(true)

    await send(engine, 'REMOVE_SVC_ACKNOWLEDGEMENT;gw1;ping')
    await send(engine, 'PROCESS_SERVICE_CHECK_RESULT;gw1;ping;0;OK - e2e card')
  })
}

test('applies a downtime for the hours set, and a dismissed card sends nothing', async ({ page }) => {
  const engine = 'checkd'
  await login(page, 'admin')
  await ready(page)
  const mark = `e2e card downtime ${Date.now()}`
  await answers(page, [
    { kind: 'action', action: { backend: engine, action: 'downtime', targets: [{ host: 'gw1' }], comment: mark, hours: 1 } },
    { kind: 'action', action: { backend: engine, action: 'comment', targets: [{ host: 'gw1' }], comment: `${mark} dismissed` } },
    { kind: 'text', text: 'Proposed a downtime.' },
    { kind: 'done', steps: 2 },
  ])
  await page.goto('/')
  const panel = await ask(page, 'downtime for gw1')
  const dismissed = panel.getByRole('group', { name: 'Comment: gw1' })
  await dismissed.getByRole('button', { name: 'Dismiss' }).click()
  await expect(dismissed).toBeHidden()

  const card = panel.getByRole('group', { name: 'Downtime: gw1' })
  await card.getByLabel('Hours').fill('0')
  await expect(card.getByRole('button', { name: 'Apply' })).toBeDisabled()
  await card.getByLabel('Hours').fill('3')
  await card.getByRole('button', { name: 'Apply' }).click()
  await expect(card.getByText('Sent')).toBeVisible()
  await fits(page)

  // The host's, and one for its services, each three hours long.
  const ids: [number, number][] = []
  await expect
    .poll(async () => {
      const rows = (await livestatus(engine, `GET downtimes\nColumns: id is_service start_time end_time\nFilter: host_name = gw1\nFilter: comment = ${mark}`)) as number[][]
      ids.splice(0, ids.length, ...rows.map((r) => [r[0] ?? 0, r[1] ?? 0] as [number, number]))
      return rows.length > 0 && rows.every((r) => (r[3] ?? 0) - (r[2] ?? 0) === 3 * 3600) && rows.some((r) => r[1] === 0) && rows.some((r) => r[1] === 1)
    })
    .toBe(true)
  expect(await livestatus(engine, `GET comments\nColumns: id\nFilter: host_name = gw1\nFilter: comment = ${mark} dismissed`)).toEqual([])

  for (const [id, service] of ids) await send(engine, `${service ? 'DEL_SVC_DOWNTIME' : 'DEL_HOST_DOWNTIME'};${id}`)
})
