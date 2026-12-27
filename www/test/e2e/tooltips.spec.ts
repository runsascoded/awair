import { test, expect } from '@playwright/test'
import { mockWorker } from './helpers/worker'

/** Tips (`tk-tooltip`) open by what they describe, including where awair's own copy failed (specs/tk-tooltip.md). */

const TIP = '.tk-tip[role="tooltip"]'

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await mockWorker(page)
  await page.goto('/?d=gym&t=-1d')
  await page.locator('.pltly-svg-plot .pltly-plot-bg').waitFor()
})

test("the ≥floor button's tip opens (its button passes the tip's ref and handlers on)", async ({ page }) => {
  await page.locator('.legend-metric-left .range-mode-btn').filter({ visible: true }).hover()
  await expect(page.locator(TIP)).toHaveText('Floor ≥0 (a to toggle); double-click to edit')
})

test("a shortcuts-modal tip opens just above its button, not in the page's corner", async ({ page }) => {
  await page.keyboard.press('?')
  const button = page.locator('.kbd-footer-btn', { hasText: 'Import' })
  await button.hover()
  const tip = page.locator(TIP)
  await expect(tip).toHaveText('Import bindings')
  const [b, t] = [(await button.boundingBox())!, (await tip.boundingBox())!]
  // Its bottom a few px above the button's top, centered over it.
  // (`+ 0`: `toEqual` tells -0 from 0)
  expect({ gap: Math.round(b.y - (t.y + t.height)) + 0, centerDx: Math.round((t.x + t.width / 2) - (b.x + b.width / 2)) + 0 }).toEqual({ gap: 6, centerDx: 0 })
})

test("the SpeedDial's button has a tip", async ({ page }) => {
  await page.locator('.kbd-speed-dial-primary').hover()
  await expect(page.locator(TIP)).toHaveText('Open command palette')
})
