import { test, expect, devices, type Page } from '@playwright/test'
import { drawnXRange, HOVER, PLOT_AREA } from './helpers/chart'
import { mockWorker } from './helpers/worker'

/**
 * Touch on the chart (pltly's `touch: 'scrub'`): one finger moves the hover, two pan and pinch x, a double tap jumps to
 * Latest (keeping the zoom), and a vertical swipe scrolls the page. Input is CDP touch events, so the browser applies the
 * chart's `touch-action` as a phone would.
 */
test.use({ ...devices['Pixel 7'] })

type Pt = { x: number, y: number }
const HOUR = 3600 * 1000

/** Load Latest 3d; returns the drawn range and a point at fractions of the plot area (x from the left, y from the top). */
async function load(page: Page) {
  await mockWorker(page)
  await page.goto('/?y=th&d=gym&t=-3d')
  await page.addStyleTag({ content: 'body { min-height: 3000px }' })
  await page.locator(PLOT_AREA).waitFor()
  await expect.poll(async () => (await drawnXRange(page))[1], { timeout: 10_000 }).toBeGreaterThan(Date.now() - HOUR)
  const box = (await page.locator(PLOT_AREA).boundingBox())!
  const at = (fx: number, fy = 0.5): Pt => ({ x: Math.round(box.x + box.width * fx), y: Math.round(box.y + box.height * fy) })
  return { range: await drawnXRange(page), at }
}

/** CDP touch input: each call is the fingers now down. */
async function fingers(page: Page) {
  const cdp = await page.context().newCDPSession(page)
  return {
    down: (pts: Pt[]) => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts }),
    move: (pts: Pt[]) => cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pts }),
    up: () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
  }
}
/** From `a` to `b` in `n` moves (whole px). */
const path = (a: Pt[], b: Pt[], n = 8) => Array.from({ length: n }, (_, i) =>
  a.map((p, j) => ({ x: Math.round(p.x + (b[j].x - p.x) * (i + 1) / n), y: Math.round(p.y + (b[j].y - p.y) * (i + 1) / n) })))

/**
 * The hover box's title ("Dec 25, 1:55AM"), as epoch ms in the page's time zone; null when no hover shows. The title has
 * no year: this year's date, unless that's in the future (early January, hovering late December).
 */
const hoverTime = (page: Page) => page.evaluate(sel => {
  const title = document.querySelector(`${sel} .title`)?.textContent
  if (!title) return null
  const inYear = (year: number) => new Date(`${title.replace(',', ` ${year}`).replace(/(AM|PM)$/, ' $1')}`).getTime()
  const year = new Date().getFullYear()
  const t = inYear(year)
  return t > Date.now() + 24 * 3600 * 1000 ? inYear(year - 1) : t
}, HOVER)
const scrolled = (page: Page) => page.evaluate(() => window.scrollY > 0)
const latest = (page: Page) => new URL(page.url()).searchParams.get('t') === '-3d'
/** Whole hours (`+ 0` turns `-0`, which `toEqual` tells apart, into `0`). */
const hours = (ms: number) => Math.round(ms / HOUR) + 0

test('a tap shows the hover there; a tap outside the chart dismisses it', async ({ page }) => {
  const { range: [start, end], at } = await load(page)
  await page.touchscreen.tap(at(0.5).x, at(0.5).y)
  // Linux Chrome follows a tap with mouse events, ending in `mouseleave`s up the tree (macOS doesn't); they once cleared
  // the hover. Send them here too.
  await page.locator(PLOT_AREA).evaluate(el => {
    for (let e: Element | null = el; e; e = e.parentElement) e.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }))
  })
  // Within one aggregation bin of the tapped time.
  await expect.poll(async () => Math.abs((await hoverTime(page))! - (start + end) / 2) < HOUR).toBe(true)
  await page.touchscreen.tap(at(0.5).x, 5)
  await expect(page.locator(HOVER)).toHaveCount(0)
})

test('one finger sideways moves the hover with it, and it stays after the finger lifts; nothing pans', async ({ page }) => {
  const { range, at } = await load(page)
  const [start, end] = range
  const f = await fingers(page)
  const stops = [0.2, 0.35, 0.5, 0.65, 0.8]
  const seen: number[] = []
  await f.down([at(stops[0])])
  for (let i = 1; i < stops.length; i++) {
    for (const pts of path([at(stops[i - 1])], [at(stops[i])], 4)) await f.move(pts)
    seen.push((await hoverTime(page))!)
  }
  await f.up()
  await page.waitForTimeout(400)
  // Each stop's hover is within one aggregation bin of the time under the finger.
  expect(seen.map((t, i) => Math.abs(t - (start + stops[i + 1] * (end - start))) < HOUR)).toEqual([true, true, true, true])
  expect({ hover: await hoverTime(page), range: await drawnXRange(page), scrolled: await scrolled(page), latest: latest(page) })
    .toEqual({ hover: seen[3], range, scrolled: false, latest: true })
})

test('a vertical swipe scrolls the page: no hover, nothing pans', async ({ page }) => {
  const { range, at } = await load(page)
  const f = await fingers(page)
  await f.down([at(0.5, 0.7)])
  for (const pts of path([at(0.5, 0.7)], [at(0.5, 0.1)])) await f.move(pts)
  await f.up()
  await page.waitForTimeout(400)
  expect({ hover: await hoverTime(page), range: await drawnXRange(page), scrolled: await scrolled(page), latest: latest(page) })
    .toEqual({ hover: null, range, scrolled: true, latest: true })
})

/** Two fingers from `a` to `b`, then lifted. */
async function twoFingers(page: Page, a: Pt[], b: Pt[]) {
  const f = await fingers(page)
  await f.down(a)
  for (const pts of path(a, b)) await f.move(pts)
  const preview = await drawnXRange(page)
  await f.up()
  await page.waitForTimeout(1000)
  return preview
}

test('two fingers moved right pan into the past, and leave Latest mode', async ({ page }) => {
  const { range: [start0, end0], at } = await load(page)
  await twoFingers(page, [at(0.3), at(0.5)], [at(0.5), at(0.7)])
  const [start1, end1] = await drawnXRange(page)
  // 20% of 3 days is about 14 h earlier; the duration stays 3 days.
  expect({ shift: hours(end1 - end0), duration: hours(end1 - start1), latest: latest(page) })
    .toEqual({ shift: -hours(0.2 * (end0 - start0)), duration: hours(end0 - start0), latest: false })
})

// pltly once took the first finger's lift as a tap (where the second had landed), and drew its hover when the new
// range's data arrived.
test('no hover after a two-finger pan', async ({ page }) => {
  const { at } = await load(page)
  await twoFingers(page, [at(0.3), at(0.5)], [at(0.5), at(0.7)])
  expect(await hoverTime(page)).toBeNull()
})

test('two fingers spread apart zoom x in about them; a double tap then jumps to Latest, keeping the zoom', async ({ page }) => {
  const { range: [start0, end0], at } = await load(page)
  const a = [at(0.4), at(0.6)], b = [at(0.3), at(0.7)]
  const box = (await page.locator(PLOT_AREA).boundingBox())!
  // The time under the fingers' midpoint stays under it; the span scales by their spacing.
  const span0 = end0 - start0
  const v = start0 + span0 * ((a[0].x + a[1].x) / 2 - box.x) / box.width
  const span = span0 * (a[1].x - a[0].x) / (b[1].x - b[0].x)
  const lo = v - span * ((b[0].x + b[1].x) / 2 - box.x) / box.width
  const seconds = (r: number[]) => r.map(t => Math.round(t / 1000))
  const preview = await twoFingers(page, a, b)
  expect(seconds(preview)).toEqual(seconds([lo, lo + span]))
  // Once lifted, the app takes the range, with the URL's duration (whole hours here).
  const [start1, end1] = await drawnXRange(page)
  expect({ duration: hours(end1 - start1), end: hours(end1 - (lo + span)), latest: latest(page) })
    .toEqual({ duration: hours(span), end: 0, latest: false })

  await page.waitForTimeout(500)
  const f = await fingers(page)
  for (let i = 0; i < 2; i++) { await f.down([at(0.5)]); await f.up() }
  await page.waitForTimeout(1000)
  const [start2, end2] = await drawnXRange(page)
  const t = new URL(page.url()).searchParams.get('t')!
  expect({ end: hours(end2 - end0), duration: hours(end2 - start2), latest: !t.includes('T') })
    .toEqual({ end: 0, duration: hours(end1 - start1), latest: true })
})
