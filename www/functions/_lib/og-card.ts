/// <reference types="@cloudflare/workers-types" />

/**
 * Shared helpers for `functions/og.ts` (renders the OG image) and
 * `functions/_middleware.ts` (rewrites `<meta og:image>` to point at the
 * current request's query string).
 *
 * The OG endpoint accepts the same URL params as the SPA — `y` (axes),
 * `t` (time range), `d` (devices), `s` (smoothing) — and renders a
 * 1200×630 card that approximates the live chart.
 */

export const OG_W = 1200
export const OG_H = 630

/** Subset of params the OG endpoint cares about. */
export interface OgParams {
  /** Raw query string (without leading `?`), used as the cache key. */
  rawSearch: string
  /** The raw `d` param, decoded as the SPA decodes it (`resolveDevices`): a leading space (`+` in the URL) adds the
   *  default device. null → the default device. */
  devices: string | null
  /** Encoded time range (`-6h`, `251123T0432`, etc.). null → default 1d. */
  timeRange: string | null
  /** Encoded y-axes (`tcaA`, `pv`, etc.). null → default temp+co2 (shown as temp+humidity: `decodeYAxes`). */
  yAxes: string | null
  /** Smoothing string the worker accepts (`auto`, `3h`, `1d`, etc.). null → off. */
  smoothing: string | null
}

export function parseOgParams(search: URLSearchParams): OgParams {
  return {
    rawSearch: search.toString(),
    // `get` has already turned `+` into a space; keep a leading one.
    devices: search.get('d'),
    timeRange: search.get('t'),
    yAxes: search.get('y'),
    smoothing: search.get('s'),
  }
}

/** Pretty-print a time-range token (`-6h` → "Last 6 hours", `-30d` → "Last 30 days"). */
export function formatTimeRange(t: string | null): string {
  if (!t) return 'Last 24 hours'
  const m = /^-(\d+)([mhd])$/.exec(t)
  if (m) {
    const n = Number.parseInt(m[1], 10)
    const unit = { m: 'minute', h: 'hour', d: 'day' }[m[2] as 'm' | 'h' | 'd']
    return `Last ${n} ${unit}${n === 1 ? '' : 's'}`
  }
  return t
}

const METRIC_NAMES: Record<string, string> = {
  temp: 'Temp',
  co2: 'CO₂',
  humid: 'Humidity',
  pm25: 'PM2.5',
  voc: 'VOC',
}

/** The axes the card draws (after `decodeYAxes`' CO₂ stand-in), as a title: "Temp + Humidity". */
export function formatYAxes(left: string, right: string | null): string {
  return right ? `${METRIC_NAMES[left]} + ${METRIC_NAMES[right]}` : METRIC_NAMES[left]
}

export function formatSmoothing(s: string | null): string {
  if (!s) return 'Raw'
  if (s === 'auto') return 'Auto smoothing'
  return `${s} smoothing`
}

export function formatDevices(names: string[]): string {
  return names.join(' · ')
}
