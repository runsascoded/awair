import type { Page } from '@playwright/test'

/** The chart: pltly's SVG backend. */
export const PLOT = '.pltly-svg-plot'
/** The plot area, where drags, taps and wheel zooms land. */
export const PLOT_AREA = `${PLOT} .pltly-plot-bg`
/** The unified hover box. */
export const HOVER = `${PLOT} .pltly-hover-unified`

/**
 * The x range the chart is drawing, as epoch ms. The app hands the chart naive local-time strings, which the axis keeps
 * (as plotly does) as wall-clock-as-UTC ms; read back in the page's time zone.
 */
export const drawnXRange = async (page: Page): Promise<[number, number]> => {
  const range = (await page.locator(`${PLOT} .pltly-xaxis`).getAttribute('data-range'))!
  return page.evaluate(r => {
    const [start, end] = r.split(',').map(ms => new Date(new Date(Number(ms)).toISOString().slice(0, -1)).getTime())
    return [start, end] as [number, number]
  }, range)
}
