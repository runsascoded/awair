import { test, expect, type Page } from '@playwright/test'
import { mockWorker } from './helpers/worker'

/**
 * CO₂ is private (specs/privacy-auth.md): an anonymous viewer sees a stand-in axis and a locked CO₂ option, which (like
 * the CO₂ hotkey and the SpeedDial) leads to sign-in at the broker; a viewer with access sees CO₂.
 */

const HINT = 'awair:signed-in'
const RETURN = 'awair:sign-in-return'
const VIEW = '/?d=gym&t=-1d'

const signedInBefore = (page: Page) => page.addInitScript(key => localStorage.setItem(key, '1'), HINT)

/** Answer the broker sign-in start (`/api/auth/oa`) without leaving, and report the URLs it was sent to. */
async function catchSignIn(page: Page): Promise<URL[]> {
  const starts: URL[] = []
  await page.route('**/api/auth/oa?*', route => {
    starts.push(new URL(route.request().url()))
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>broker</title>' })
  })
  return starts
}

const tableHeaders = (page: Page) => page.locator('table thead th').allTextContents()

test('anonymous: CO₂ is locked, its axis shows humidity, and nothing asks who you are', async ({ page }) => {
  const whoamis: string[] = []
  page.on('request', req => { if (req.url().includes('/api/auth/')) whoamis.push(req.url()) })
  await mockWorker(page, { co2: false })
  await page.goto(VIEW)

  const right = page.locator('.legend-metric-right select')
  await expect(right).toHaveValue('humid')
  await expect(page.locator('.legend-metric-left select')).toHaveValue('temp')
  await expect(right.locator('option[value="co2"]')).toHaveText('🔒 CO₂')
  await expect.poll(() => tableHeaders(page)).toEqual(['Time', 'Temp (°F)', 'Humidity (%)', 'VOC (ppb)', 'PM2.5 (μg/m³)'])

  // Picking the locked CO₂ opens the access modal; the axis stays on humidity.
  await right.selectOption('co2')
  const modal = page.locator('.access-modal')
  await expect(modal.locator('h2')).toHaveText('CO₂ is private')
  await expect(modal.locator('p')).toHaveText([
    'Only people the owner has given access can see CO₂; every other metric here is public.',
    "Sign in with Google to see it. If your account doesn't have access yet, you can request it.",
  ])
  await expect(right).toHaveValue('humid')

  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  // The CO₂ hotkey opens the same modal.
  await page.locator('body').click({ position: { x: 5, y: 5 } })
  await page.keyboard.press('c')
  await expect(modal.locator('h2')).toHaveText('CO₂ is private')

  expect(whoamis).toEqual([])
})

test("anonymous: Log in leaves for the broker, returning to the same view", async ({ page }) => {
  await mockWorker(page, { co2: false })
  const starts = await catchSignIn(page)
  await page.goto(`${VIEW}&y=tc`)
  await page.locator('.legend-metric-right select').selectOption('co2')
  await page.locator('.access-modal').getByRole('button', { name: 'Sign in' }).click()
  await expect.poll(() => starts.length).toBe(1)
  expect(Object.fromEntries(starts[0].searchParams)).toEqual({ next: `${VIEW}&y=tc` })
  expect(starts[0].origin + starts[0].pathname).toBe('https://api.air.rbw.sh/api/auth/oa')
})

test('signed in: CO₂ is on its axis, selectable, and in the table', async ({ page }) => {
  await signedInBefore(page)
  await mockWorker(page, { co2: true, whoami: { email: 'friend@example.com' } })
  await page.goto(VIEW)

  const right = page.locator('.legend-metric-right select')
  await expect(right).toHaveValue('co2')
  await expect(right.locator('option[value="co2"]')).toBeEnabled()
  await expect.poll(() => tableHeaders(page)).toEqual(['Time', 'Temp (°F)', 'Humidity (%)', 'CO₂ (ppm)', 'VOC (ppb)', 'PM2.5 (μg/m³)'])
})

test('a refused sign-in puts the view back and offers Request access', async ({ page }) => {
  await page.addInitScript(([hint, ret, back]) => {
    // As `signIn` left them, on the first load only (the callback's landing).
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1')
      localStorage.setItem(hint, '1')
      sessionStorage.setItem(ret, back)
    }
  }, [HINT, RETURN, `${VIEW}&y=tc`])
  await mockWorker(page, { co2: false })
  const requests: unknown[] = []
  await page.route('**/api/auth/request', route => {
    requests.push(route.request().postDataJSON())
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'pending' }) })
  })
  await page.goto(`/?denied=${encodeURIComponent('stranger@example.com')}`)

  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(`${VIEW}&y=tc`)
  const modal = page.locator('.access-modal')
  await expect(modal.locator('h2')).toHaveText('No CO₂ access yet')
  await expect(modal.locator('p').first()).toHaveText("Your Google account stranger@example.com doesn't have access to CO₂.")
  expect(await page.evaluate(key => localStorage.getItem(key), HINT)).toBeNull()

  await modal.locator('textarea').fill('  A friend; curious about the gym.  ')
  await modal.getByRole('button', { name: 'Request access' }).click()
  await expect(modal.locator('h2')).toHaveText('Request sent')
  expect(requests).toEqual([{ email: 'stranger@example.com', note: 'A friend; curious about the gym.' }])
})

test('signed in before, session gone: one silent attempt at the broker', async ({ page }) => {
  await signedInBefore(page)
  await mockWorker(page, { co2: false, whoami: null })
  const starts = await catchSignIn(page)
  await page.goto(VIEW)
  await expect.poll(() => starts.length).toBe(1)
  expect(Object.fromEntries(starts[0].searchParams)).toEqual({ next: VIEW, prompt: 'none' })
})
