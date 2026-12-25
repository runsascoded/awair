/**
 * Privacy-gating helpers for `awair-serve`, kept pure and dependency-free so
 * they can be unit-tested offline (`scripts/gating-test.ts`). Both are
 * security-sensitive: a wrong column name here would leak CO₂ to anon viewers,
 * and a wrong origin match would hand the session cookie to a foreign site.
 */

/**
 * Whether a `/q` record key carries CO₂ data: `co2_{n,sum,sumsq}`, and the
 * `co2_smooth_{n,sum,sumsq}` that `?smooth=` adds. Matched by prefix, not a
 * fixed list, so a column added later fails closed (stripped) rather than open.
 */
export const isCo2Col = (key: string): boolean => key === 'co2' || key.startsWith('co2_')

/** Delete CO₂ columns from every row of a `/q` body's `records` (mutates + returns it). */
export function stripCo2(body: Record<string, unknown>): Record<string, unknown> {
  const records = body.records
  if (Array.isArray(records)) {
    for (const r of records) {
      if (r !== null && typeof r === 'object') {
        const row = r as Record<string, unknown>
        for (const k of Object.keys(row)) if (isCo2Col(k)) delete row[k]
      }
    }
  }
  return body
}

/**
 * Origins allowed to send credentialed (cookie) requests: the dashboard and
 * local dev. Returns the echoed origin (never `*`, which browsers forbid with
 * credentials) or null for anything else — in which case the caller falls back
 * to the public, non-credentialed `*`.
 */
export function credentialedOrigin(origin: string | null): string | null {
  if (origin === null) return null
  let host: string
  try {
    host = new URL(origin).hostname
  } catch {
    return null
  }
  if (host === 'air.rbw.sh' || host === 'localhost' || host === '127.0.0.1') return origin
  return null
}
