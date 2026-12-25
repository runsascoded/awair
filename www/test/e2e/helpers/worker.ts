import type { Page } from '@playwright/test'

export const GYM = { deviceId: 17617, name: 'Gym', deviceType: 'awair-element', genesisTs: 1749146400000, active: true }
const STEP_MS = 5 * 60 * 1000

export interface WorkerMock {
  /** Include CO₂ in `/q` rows, as the worker does only for a session with access. Default true. */
  co2?: boolean
  /** `/api/auth/whoami`'s answer: a signed-in identity, or null for 401. Unset: no route (a request would go to the network). */
  whoami?: { email: string } | null
}

/**
 * Stand in for `awair-serve`: `/devices` (Gym only), `/q` (one synthetic row per 5 min over the asked range, ending at
 * the last 5-min step before now), `/api/auth/whoami`, and the cascade's telemetry `/event` (keeps test runs out of the
 * live D1).
 */
export async function mockWorker(page: Page, { co2 = true, whoami }: WorkerMock = {}) {
  await page.route('**/devices', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([GYM]) }))
  await page.route('**/event', route => route.fulfill({ status: 204 }))
  await page.route(/\/q\?/, route => {
    const url = new URL(route.request().url())
    const from = Date.parse(url.searchParams.get('from')!)
    const to = Math.min(Date.parse(url.searchParams.get('to')!), Date.now())
    const records = []
    for (let ts = Math.ceil(from / STEP_MS) * STEP_MS; ts <= to; ts += STEP_MS) {
      const phase = ts / (6 * 3600 * 1000)
      const values: Record<string, number> = { temp: 70 + 3 * Math.sin(phase), pm10: 5, pm25: 3, humid: 45 + 5 * Math.cos(phase), voc: 200 }
      if (co2) values.co2 = 600 + 100 * Math.cos(phase)
      const row: Record<string, number> = { ts, device_id: GYM.deviceId }
      for (const [m, v] of Object.entries(values)) Object.assign(row, { [`${m}_n`]: 1, [`${m}_sum`]: v, [`${m}_sumsq`]: v * v })
      records.push(row)
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ records, plan: { outputTier: '5min', outputBin: '5min', authoritativeEnd: null, segments: [] } }),
    })
  })
  if (whoami !== undefined) {
    await page.route('**/api/auth/whoami', route => whoami
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ kind: 'sso', admin: false, scopes: ['*'], ...whoami }) })
      : route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'unauthenticated', reason: null }) }))
  }
}
