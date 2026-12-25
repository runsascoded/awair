/**
 * CO₂ is private: it tracks whether someone's home (specs/privacy-auth.md).
 * The worker omits it for anonymous requests, so wherever it isn't available
 * (an anonymous viewer, an OG card), its axis shows another metric instead of
 * an empty one. Shared by the dashboard and `functions/_lib/og-chart.ts`.
 */

export type AxisMetric = 'temp' | 'co2' | 'humid' | 'pm25' | 'voc'

/**
 * The axes to show without CO₂: on the left it becomes temperature (humidity,
 * when the right axis is already temperature); on the right it becomes
 * humidity (no right axis, when the left is already humidity). Axes without
 * CO₂ come back unchanged.
 */
export function withoutCo2<M extends AxisMetric>(l: M, r: M | 'none'): { l: AxisMetric, r: AxisMetric | 'none' } {
  const left: AxisMetric = l === 'co2' ? (r === 'temp' ? 'humid' : 'temp') : l
  const right: AxisMetric | 'none' = r === 'co2' ? (left === 'humid' ? 'none' : 'humid') : r
  return { l: left, r: right }
}
