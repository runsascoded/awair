/**
 * Live smoke test of the worker's anon privacy gating, against any base URL:
 * a local `wrangler dev`, or the deployed `https://api.air.rbw.sh`.
 *
 *   pnpm gating-smoke http://localhost:5151
 *   pnpm gating-smoke https://api.air.rbw.sh
 *
 * Every request is made without a session cookie, so it exercises what an
 * anonymous visitor gets. Exits non-zero on any failure. With an empty store
 * (local dev), `/q` returns no records and the CO₂-column checks are skipped
 * and reported as such; against prod they must run.
 */
import { deepStrictEqual, strictEqual } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = (process.argv[2] ?? '').replace(/\/$/, '')
if (!base) {
  console.error('usage: gating-smoke <base-url>   e.g. http://localhost:5151')
  process.exit(2)
}
const deviceId = process.argv[3] ?? '137496'

const HERE = dirname(fileURLToPath(import.meta.url))
const toml = readFileSync(join(HERE, '..', 'wrangler.toml'), 'utf8')
const tomlVar = (name: string): string => {
  const v = new RegExp(`^${name}\\s*=\\s*"([^"]+)"`, 'm').exec(toml)?.[1]
  if (!v) throw new Error(`${name} not found in wrangler.toml [vars]`)
  return v
}
const issuer = tomlVar('OA_LOGIN_ISSUER')
const clientId = tomlVar('OA_LOGIN_CLIENT_ID')

/** Non-CO₂ metrics anon viewers keep. */
const PUBLIC_METRICS = ['humid', 'pm10', 'pm25', 'temp', 'voc']

let failures = 0
let skipped = 0
async function check(name: string, fn: () => Promise<void | 'skip'>): Promise<void> {
  try {
    const r = await fn()
    if (r === 'skip') {
      skipped++
      console.log(`skip  ${name}`)
    } else {
      console.log(`  ok  ${name}`)
    }
  } catch (e) {
    failures++
    console.error(`FAIL  ${name}\n      ${(e as Error).message.replace(/\n/g, '\n      ')}`)
  }
}

function qUrl(extra: Record<string, string> = {}): string {
  const to = new Date()
  const from = new Date(to.getTime() - 3 * 3600_000)
  const p = new URLSearchParams({
    from: from.toISOString(), to: to.toISOString(), device_id: deviceId, bin_budget: '8', ...extra,
  })
  return `${base}/q?${p}`
}

/** Metric families present in `/q` records: `temp_n` → `temp`, `co2_smooth_n` → `co2_smooth`. */
function families(records: Record<string, unknown>[]): string[] {
  const s = new Set<string>()
  for (const r of records) for (const k of Object.keys(r)) if (k.endsWith('_n')) s.add(k.slice(0, -2))
  return [...s].sort()
}

/** Keys of all records that aren't metric aggregates (expect exactly `device_id`, `ts`). */
function nonMetricKeys(records: Record<string, unknown>[]): string[] {
  const s = new Set<string>()
  for (const r of records) for (const k of Object.keys(r)) if (!/_(n|sum|sumsq)$/.test(k)) s.add(k)
  return [...s].sort()
}

async function anonQ(extra: Record<string, string>, expectFamilies: string[]): Promise<void | 'skip'> {
  const res = await fetch(qUrl(extra))
  strictEqual(res.status, 200)
  strictEqual(res.headers.get('cache-control'), 'no-store')
  const body = await res.json() as { records: Record<string, unknown>[] }
  if (body.records.length === 0) return 'skip'
  deepStrictEqual(families(body.records), expectFamilies)
  deepStrictEqual(nonMetricKeys(body.records), ['device_id', 'ts'])
}

await check('anon /q: no co2_* columns, all other metrics present', () =>
  anonQ({}, PUBLIC_METRICS))

await check('anon /q?smooth=auto: no co2_* or co2_smooth_* columns', () =>
  anonQ({ smooth: 'auto' }, [...PUBLIC_METRICS, ...PUBLIC_METRICS.map(m => `${m}_smooth`)].sort()))

await check('anon /files/list → 401', async () => {
  const res = await fetch(`${base}/files/list`)
  strictEqual(res.status, 401)
})

await check('/api/auth/oa → the broker, as client `awair`, back to this worker', async () => {
  const res = await fetch(`${base}/api/auth/oa?next=${encodeURIComponent('/?y=co2')}`, { redirect: 'manual' })
  strictEqual(res.status, 302)
  const loc = new URL(res.headers.get('location') ?? '')
  const q = loc.searchParams
  deepStrictEqual(
    {
      authorize: `${loc.origin}${loc.pathname}`,
      client_id: q.get('client_id'),
      redirect_uri: q.get('redirect_uri'),
      response_type: q.get('response_type'),
      scope: q.get('scope'),
      prompt: q.get('prompt'),
    },
    {
      authorize: `${issuer}/oidc/authorize`,
      client_id: clientId,
      redirect_uri: `${base}/api/auth/oa/callback`,
      response_type: 'code',
      scope: 'openid email profile',
      prompt: null,
    },
  )
})

await check('anon /api/auth/whoami → 401 unauthenticated', async () => {
  const res = await fetch(`${base}/api/auth/whoami`)
  strictEqual(res.status, 401)
  deepStrictEqual(await res.json(), { error: 'unauthenticated', reason: null })
})

await check('CORS from https://air.rbw.sh: echoed origin + credentials', async () => {
  const res = await fetch(`${base}/health?probe=1`, { headers: { Origin: 'https://air.rbw.sh' } })
  strictEqual(res.headers.get('access-control-allow-origin'), 'https://air.rbw.sh')
  strictEqual(res.headers.get('access-control-allow-credentials'), 'true')
  strictEqual(res.headers.get('vary'), 'Origin')
})

await check('CORS from a foreign origin: public * without credentials', async () => {
  const res = await fetch(`${base}/health?probe=1`, { headers: { Origin: 'https://evil.example' } })
  strictEqual(res.headers.get('access-control-allow-origin'), '*')
  strictEqual(res.headers.get('access-control-allow-credentials'), null)
  strictEqual(res.headers.get('vary'), 'Origin')
})

console.log(`\n${failures} failed, ${skipped} skipped`)
process.exit(failures > 0 ? 1 : 0)
