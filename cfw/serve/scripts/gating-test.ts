/**
 * Offline unit tests for the privacy-gating helpers (`src/gating.ts`), the two
 * security-sensitive pure functions behind anon CO₂ gating and credentialed
 * CORS. Run via `npx tsx scripts/gating-test.ts` (exits non-zero on failure).
 */
import { deepStrictEqual, strictEqual } from 'node:assert/strict'

import { credentialedOrigin, stripCo2 } from '../src/gating'

let failures = 0
function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`  ok  ${name}`)
  } catch (e) {
    failures++
    console.error(`FAIL  ${name}\n      ${(e as Error).message.replace(/\n/g, '\n      ')}`)
  }
}

// A representative `/q` record, all six metrics present (shape from the live worker).
const fullRecord = () => ({
  ts: 1797732000000, device_id: 137496,
  temp_n: 30, temp_sum: 2168.46, temp_sumsq: 156740.6776,
  co2_n: 30, co2_sum: 26305, co2_sumsq: 23074895,
  pm10_n: 30, pm10_sum: 43, pm10_sumsq: 71,
  pm25_n: 30, pm25_sum: 13, pm25_sumsq: 15,
  humid_n: 30, humid_sum: 1320.34, humid_sumsq: 58110.0794,
  voc_n: 30, voc_sum: 21656, voc_sumsq: 15667172,
})

// The same record with exactly the three CO₂ columns gone, everything else intact.
const strippedRecord = () => ({
  ts: 1797732000000, device_id: 137496,
  temp_n: 30, temp_sum: 2168.46, temp_sumsq: 156740.6776,
  pm10_n: 30, pm10_sum: 43, pm10_sumsq: 71,
  pm25_n: 30, pm25_sum: 13, pm25_sumsq: 15,
  humid_n: 30, humid_sum: 1320.34, humid_sumsq: 58110.0794,
  voc_n: 30, voc_sum: 21656, voc_sumsq: 15667172,
})

check('stripCo2 drops exactly co2_* across every record, keeps all else', () => {
  const body = { records: [fullRecord(), fullRecord()], plan: { outputTier: 'm30' } }
  deepStrictEqual(stripCo2(body), {
    records: [strippedRecord(), strippedRecord()],
    plan: { outputTier: 'm30' },
  })
})

// `/q?smooth=…` adds `<metric>_smooth_{n,sum,sumsq}` per metric; CO₂'s must go too.
const smoothCols = (m: string, n: number, sum: number, sumsq: number) => ({
  [`${m}_smooth_n`]: n, [`${m}_smooth_sum`]: sum, [`${m}_smooth_sumsq`]: sumsq,
})

check('stripCo2 also drops co2_smooth_* (smoothed series), keeps other smooth cols', () => {
  const body = {
    records: [{
      ...fullRecord(),
      ...smoothCols('temp', 150, 10842.3, 783703.4),
      ...smoothCols('co2', 150, 131525, 115374475),
      ...smoothCols('voc', 150, 108280, 78335860),
    }],
  }
  deepStrictEqual(stripCo2(body), {
    records: [{
      ...strippedRecord(),
      ...smoothCols('temp', 150, 10842.3, 783703.4),
      ...smoothCols('voc', 150, 108280, 78335860),
    }],
  })
})

check('stripCo2 leaves an empty records list unchanged', () => {
  deepStrictEqual(stripCo2({ records: [], plan: {} }), { records: [], plan: {} })
})

check('stripCo2 leaves a body with no records key unchanged', () => {
  deepStrictEqual(stripCo2({ error: 'from and to query params required (ISO-8601)' }),
    { error: 'from and to query params required (ISO-8601)' })
})

check('stripCo2 mutates in place (returns the same reference)', () => {
  const body: Record<string, unknown> = { records: [fullRecord()] }
  strictEqual(stripCo2(body), body)
})

check('credentialedOrigin echoes the dashboard + local dev origins', () => {
  strictEqual(credentialedOrigin('https://air.rbw.sh'), 'https://air.rbw.sh')
  strictEqual(credentialedOrigin('http://localhost:5173'), 'http://localhost:5173')
  strictEqual(credentialedOrigin('http://127.0.0.1:3000'), 'http://127.0.0.1:3000')
})

check('credentialedOrigin rejects everything else (exact host, no suffix match)', () => {
  strictEqual(credentialedOrigin(null), null)
  strictEqual(credentialedOrigin('https://evil.com'), null)
  strictEqual(credentialedOrigin('https://api.air.rbw.sh'), null)
  strictEqual(credentialedOrigin('https://notair.rbw.sh'), null)
  strictEqual(credentialedOrigin('https://air.rbw.sh.evil.com'), null)
  strictEqual(credentialedOrigin('not a url'), null)
})

if (failures > 0) {
  console.error(`\n${failures} test(s) failed`)
  process.exit(1)
}
console.log('\nall gating tests passed')
