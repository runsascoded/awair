import { test, expect } from '@playwright/test'
import { HOVER, PLOT_AREA } from './helpers/chart'
import { mockWorker } from './helpers/worker'

/**
 * The unified hover box lists each metric's header, then its devices' rows. The ±σ bands' `fill: 'tonexty'` would make
 * the legend order (which the box follows) default to reversed, putting each header under its rows.
 */
test('the hover box lists each metric header above its rows', async ({ page }) => {
  await mockWorker(page)
  await page.goto('/?y=th&d=gym&t=-1d')
  const box = (await page.locator(PLOT_AREA).boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await expect(page.locator(HOVER)).toBeVisible()
  const lines = await page.locator(`${HOVER} text`).evaluateAll(ts => ts.map(t => t.textContent ?? ''))
  // The first line is the hovered time; numbers vary with the clock, so they're masked.
  expect(lines.slice(1).map(l => l.replace(/\d+(\.\d+)?/g, '#'))).toEqual([
    'Temperature (°F)',
    'Gym: # ±# (n=#)',
    'Humidity (%)',
    'Gym: # ±# (n=#)',
  ])
})
