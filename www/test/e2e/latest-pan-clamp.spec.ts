import { test, expect, type Page } from '@playwright/test'
import { drawnXRange as drawnRange, PLOT_AREA } from './helpers/chart'
import { mockWorker } from './helpers/worker'

/**
 * In Latest mode, a pan past the latest reading snaps back to Latest: the axis must show the
 * latest window again, not stay panned into the empty future (specs/done/pltly-x-range.md).
 */

test('a pan past the latest reading, in Latest mode, snaps back to the latest window', async ({ page }) => {
  await mockWorker(page)
  await page.goto('/?y=th&d=gym&t=-3d')
  await page.locator(PLOT_AREA).waitFor()
  await expect.poll(async () => (await drawnRange(page))[1], { timeout: 10_000 }).toBeGreaterThan(Date.now() - 3600 * 1000)
  const [start0, end0] = await drawnRange(page)

  // Drag the plot left: later times come into view, past the latest reading.
  const box = (await page.locator(PLOT_AREA).boundingBox())!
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
  await page.locator(PLOT_AREA).waitFor()
  await expect.poll(async () => (await drawnRange(page))[1], { timeout: 10_000 }).toBeGreaterThan(Date.now() - 3600 * 1000)
  return { range: await drawnRange(page), box: (await page.locator(PLOT_AREA).boundingBox())! }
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

test('a plain scroll over the chart scrolls the page; the chart stays', async ({ page }) => {
  const { range, box } = await loadLatest3d(page)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(0, 300)
  await page.waitForTimeout(1500)
  expect({ range: await drawnRange(page), scrolled: await page.evaluate(() => window.scrollY > 0) }).toEqual({ range, scrolled: true })
})
