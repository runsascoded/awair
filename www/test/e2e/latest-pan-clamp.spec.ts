import { test, expect, type Page } from '@playwright/test'

/**
 * In Latest mode, a pan past the latest reading snaps back to Latest: the axis must show the
 * latest window again, not stay panned into the empty future (specs/pltly-x-range.md).
 */

const DEVICE = { deviceId: 17617, name: 'Gym', deviceType: 'awair-element', genesisTs: 1749146400000, active: true }
const STEP_MS = 5 * 60 * 1000

async function mockWorker(page: Page) {
  await page.route('**/devices', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([DEVICE]) }))
  // The client's telemetry beacon (cascade `/event`): keep test runs out of the live D1.
  await page.route('**/event', route => route.fulfill({ status: 204 }))
  // `/q`: one synthetic row per 5 min over the asked range, ending at the last 5-min step before now.
  await page.route(/\/q\?/, route => {
    const url = new URL(route.request().url())
    const from = Date.parse(url.searchParams.get('from')!)
    const to = Math.min(Date.parse(url.searchParams.get('to')!), Date.now())
    const records = []
    for (let ts = Math.ceil(from / STEP_MS) * STEP_MS; ts <= to; ts += STEP_MS) {
      const phase = ts / (6 * 3600 * 1000)
      const values = { temp: 70 + 3 * Math.sin(phase), co2: 600 + 100 * Math.cos(phase), pm10: 5, pm25: 3, humid: 45 + 5 * Math.cos(phase), voc: 200 }
      const row: Record<string, number> = { ts, device_id: DEVICE.deviceId }
      for (const [m, v] of Object.entries(values)) Object.assign(row, { [`${m}_n`]: 1, [`${m}_sum`]: v, [`${m}_sumsq`]: v * v })
      records.push(row)
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ records, plan: { outputTier: '5min', outputBin: '5min', authoritativeEnd: null, segments: [] } }),
    })
  })
}

/** The x range plotly is drawing, as epoch ms. */
const drawnRange = (page: Page) =>
  page.evaluate(() => {
    const gd = document.querySelector('.js-plotly-plot') as unknown as { _fullLayout: { xaxis: { range: [string, string] } } }
    return gd._fullLayout.xaxis.range.map(s => new Date(s).getTime())
  })

test('a pan past the latest reading, in Latest mode, snaps back to the latest window', async ({ page }) => {
  await mockWorker(page)
  await page.goto('/?y=th&d=gym&t=-3d')
  await page.locator('.js-plotly-plot .nsewdrag').waitFor()
  await expect.poll(async () => (await drawnRange(page))[1], { timeout: 10_000 }).toBeGreaterThan(Date.now() - 3600 * 1000)
  const [start0, end0] = await drawnRange(page)

  // Drag the plot left: later times come into view, past the latest reading.
  const box = (await page.locator('.js-plotly-plot .nsewdrag').boundingBox())!
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + box.width * 0.7, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.3, y, { steps: 10 })
  await page.mouse.up()
  await page.waitForTimeout(1500)

  const [start1, end1] = await drawnRange(page)
  const minutes = (ms: number) => Math.round(ms / 60_000)
  // Back to the same window, give or take a minute of clock drift between the reads.
  const moved = { start: minutes(start1 - start0), end: minutes(end1 - end0) }
  expect(Math.abs(moved.start), `start moved ${moved.start} min`).toBeLessThanOrEqual(1)
  expect(Math.abs(moved.end), `end moved ${moved.end} min`).toBeLessThanOrEqual(1)
  expect(new URL(page.url()).searchParams.get('t')).toBe('-3d')
})

/** Load Latest 3d and wait until the axis shows it; returns the drawn range and the plot's drag box. */
async function loadLatest3d(page: Page) {
  await mockWorker(page)
  await page.goto('/?y=th&d=gym&t=-3d')
  await page.locator('.js-plotly-plot .nsewdrag').waitFor()
  await expect.poll(async () => (await drawnRange(page))[1], { timeout: 10_000 }).toBeGreaterThan(Date.now() - 3600 * 1000)
  return { range: await drawnRange(page), box: (await page.locator('.js-plotly-plot .nsewdrag').boundingBox())! }
}

test('a pan into the past holds, and leaves Latest mode', async ({ page }) => {
  const { range: [start0, end0], box } = await loadLatest3d(page)
  const y = box.y + box.height / 2
  // Drag right by 40% of the plot: earlier times come into view.
  await page.mouse.move(box.x + box.width * 0.3, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.7, y, { steps: 10 })
  await page.mouse.up()
  await page.waitForTimeout(1500)

  const [start1, end1] = await drawnRange(page)
  const hours = (ms: number) => Math.round(ms / 3_600_000)
  // 40% of 3 days is about 29 h earlier; the duration stays 3 days.
  expect({ shift: hours(end1 - end0), duration: hours(end1 - start1) }).toEqual({ shift: -hours(0.4 * (end0 - start0)), duration: hours(end0 - start0) })
  expect(new URL(page.url()).searchParams.get('t')).not.toBe('-3d')
})

test('a ctrl+scroll zoom out, in Latest mode, keeps the end at the latest reading', async ({ page }) => {
  const { range: [start0, end0], box } = await loadLatest3d(page)
  // Scroll zoom needs ⌘ or ctrl held (a plain wheel scrolls the page).
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, 300)
  await page.keyboard.up('Control')
  await page.waitForTimeout(1500)

  const [start1, end1] = await drawnRange(page)
  const minutes = (ms: number) => Math.round(ms / 60_000)
  expect(start1 - start0, 'the window widened').toBeLessThan(-3600 * 1000)
  expect(Math.abs(minutes(end1 - end0)), `end moved ${minutes(end1 - end0)} min`).toBeLessThanOrEqual(1)
})
