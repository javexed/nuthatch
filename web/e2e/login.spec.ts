import { expect, test } from '@playwright/test'
import { ENGINES, fits, goTo, livestatus, login, logout, send } from './helpers'

test('a wrong password says so and stays', async ({ page }) => {
  await login(page, 'admin', 'wrong')
  await expect(page.getByRole('alert')).toHaveText('wrong user or password')
  await expect(page).toHaveURL(/\/login/)
  await fits(page)
})

test('logging out ends the session', async ({ page }) => {
  await login(page, 'admin')
  await logout(page)
  await expect(page).toHaveURL(/\/login/)
  await page.goto('/hosts')
  await expect(page).toHaveURL(/\/login\?to=\/hosts/)
})

test('this device: where notifications are turned on', async ({ page }) => {
  await login(page, 'admin')
  await goTo(page, test.info().project.name === 'phone' ? 'This device' : 'admin')
  await expect(page.getByRole('heading', { name: 'This device' })).toBeVisible()
  const box = page.getByRole('region', { name: 'Notifications', exact: true })
  await expect(box).toContainText('None')
  await fits(page)
})

test('this device: a theme, kept and drawn before the page', async ({ page }) => {
  await login(page, 'admin')
  await goTo(page, test.info().project.name === 'phone' ? 'This device' : 'admin')
  const themes = page.getByRole('radiogroup', { name: 'Theme' })
  await expect(themes.getByRole('radio', { name: 'System' })).toBeChecked()
  await fits(page)
  await themes.getByText('Night').click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'night')
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(0, 0, 0)')
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#0c0e11')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'night')
  await expect(page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name: 'Night' })).toBeChecked()
  await page.getByRole('radiogroup', { name: 'Theme' }).getByText('System').click()
  await expect(page.locator('html')).not.toHaveAttribute('data-theme')
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(245, 246, 248)')
})

/** What a Chromium browser says when the page can be installed. */
const offered = () => {
  const offer = Object.assign(new Event('beforeinstallprompt'), {
    prompt: async () => void ((window as unknown as { asked: number }).asked = ((window as unknown as { asked?: number }).asked ?? 0) + 1),
    userChoice: Promise.resolve({ outcome: 'dismissed' }),
  })
  window.dispatchEvent(offer)
}

test('installing as an app: a button when the browser offers it, and only then', async ({ page }) => {
  await login(page, 'admin')
  const button = page.getByRole('banner').getByRole('button', { name: 'Install' })
  await expect(button).toHaveCount(0)
  await page.evaluate(offered)
  await expect(button).toBeVisible()
  await fits(page)
  // The browser is asked once; what it offered is then used up.
  await button.click()
  await expect(button).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(1)
  // It is with the device's own things too, until the app is installed.
  await goTo(page, test.info().project.name === 'phone' ? 'This device' : 'admin')
  const box = page.getByRole('region', { name: 'App' })
  await expect(box).toHaveCount(0)
  await page.evaluate(offered)
  await expect(box.getByRole('button', { name: 'Install' })).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')))
  await expect(box).toHaveCount(0)
  await expect(button).toHaveCount(0)
})

/** Whether each engine sends notifications, as it says itself. */
const sending = () => Promise.all(ENGINES.map(async (engine) => (await livestatus(engine, 'GET status\nColumns: enable_notifications'))[0]?.[0]))

test('every notification is paused for a while, and resumed', async ({ page }) => {
  await login(page, 'admin')
  const note = page.getByRole('banner').getByRole('link', { name: 'Notifications paused' })
  await expect(note).toHaveCount(0)
  await goTo(page, test.info().project.name === 'phone' ? 'This device' : 'admin')
  const box = page.getByRole('region', { name: 'All notifications' })
  try {
    await box.getByRole('button', { name: '1 hour' }).click()
    // A pause that ends after midnight is shown with its day first: "Sun 12:47 AM".
    await expect(box).toContainText(/Paused until (\p{L}+\.? )?\d/u)
    await expect.poll(sending).toEqual([0, 0])
    // It is said on every page for as long as it lasts.
    await expect(note).toBeVisible()
    await fits(page)
    await page.goto('/')
    await expect(note).toBeVisible()
    await note.click()
    await expect(page.getByRole('heading', { name: 'This device' })).toBeVisible()
    await box.getByRole('button', { name: 'Resume' }).click()
    await expect(box.getByRole('button', { name: 'Until resumed' })).toBeVisible()
    await expect(note).toHaveCount(0)
    await expect.poll(sending).toEqual([1, 1])
    // One without an end says none.
    await box.getByRole('button', { name: 'Until resumed' }).click()
    await expect(box.locator('.paused strong')).toHaveText('Paused')
    await box.getByRole('button', { name: 'Resume' }).click()
    await expect(note).toHaveCount(0)
  } finally {
    // Whatever went wrong above, the engines are left sending.
    for (const engine of ENGINES) await send(engine, 'ENABLE_NOTIFICATIONS')
  }
  await expect.poll(sending).toEqual([1, 1])
})

test('pausing every notification is not for who may only look', async ({ page }) => {
  await login(page, 'viewer')
  await goTo(page, test.info().project.name === 'phone' ? 'This device' : 'viewer')
  await expect(page.getByRole('heading', { name: 'This device' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Notifications', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: 'All notifications' })).toHaveCount(0)
  const csrf = ((await (await page.request.get('/api/v1/session')).json()) as { csrf: string }).csrf
  const refused = await page.request.post('/api/v1/notifications/pause', { headers: { 'X-Nuthatch-CSRF': csrf }, data: { hours: 1 } })
  expect(refused.status()).toBe(403)
  expect(((await refused.json()) as { error: string }).error).toContain('system_commands')
  expect(await sending()).toEqual([1, 1])
})
