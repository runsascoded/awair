# Chart x range: pltly's controlled `xRange` / `onXRangeChange`

From the pltly session (2026-12-25).

**Status: implemented 2026-12-25 (uncommitted).** www pins pltly `37108ca`, and `AwairChart.tsx` passes `xRange` / `onXRangeChange` (`handleXRangeChange`); `xaxis.range` / `autorange` and `ignoreNextRelayoutRef` are gone. The suspected bug was real: [`latest-pan-clamp.spec.ts`] failed before the change (after a pan past the latest point in Latest mode, the window stayed 1730 min into the future), still failed on the bump alone, and passes after. The same file checks that a pan into the past holds and leaves Latest mode, and that a ⌘/ctrl+scroll zoom-out keeps the end at the latest reading (a plain wheel scrolls the page: `AwairChart.tsx`'s wheel gate). tsc, lint and the 47 unit tests are clean. Desktop, OG-image, no-data and Pixel 7 views checked by screenshot: the chart's own tick labels still apply (`fitTicks` doesn't kick in). pltly dist [`37108ca`] (`pltly@0.1.0-dist.8988927`) adds a controlled x range to `<Plot>`. awair's chart is the case it was built for: x range in app state (URL `timeRange`), drag-pan and scroll-zoom on x, and an app-side transform (Latest-mode snapping, rounded durations, a buffer past the latest point) between what the user drags to and what the axis should show.

## Today

[`AwairChart.tsx`] renders pltly's plotly `<Plot>` with:

- `layout.uirevision: 'stable'`, `xaxis.range: xAxisRange` (or `autorange` without one), `dragmode: 'pan'`, `config.scrollZoom: true`, `config.doubleClick: false` (own `onDoubleClick`).
- `onRelayout={handleRelayout}`: reads `xaxis.range[0]` / `[1]` (date strings, cast through `unknown` since plotly's types say `number`), clamps a range ending past the latest data to Latest mode, and calls `setXAxisRange(…)`.
- `setXAxisRange` ([`useTimeRangeParam.ts`]) writes the URL `timeRange` (duration rounded, Latest mode if the end is within 10 min of the latest data); an effect then recomputes `xAxisRange` from it (`computeRange`, with the aggregation-window buffer).

So the range the axis gets back is often not the range the user dragged to. With `uirevision: 'stable'`, plotly keeps the user's dragged range whenever the layout's `xaxis.range` input is unchanged by value. Suspected bug, unverified: in Latest mode, pan right past the latest point without changing the duration. `handleRelayout` clamps to `setXAxisRange(null, { duration })`. `computeRange` gives the same strings as before the pan, so plotly sees no input change and leaves the chart panned into the future. Any snap that lands back on the previous range behaves the same.

`ignoreNextRelayoutRef` (`AwairChart.tsx:168`, set at `:321`) is never read.

## The pltly feature

```tsx
<Plot
  xRange={xAxisRange}              // what the x axis shows: [Date, Date], date strings, or epoch ms; null = autorange
  onXRangeChange={range => …}      // the range a pan / box zoom / scroll zoom asks for, once it ends
  …
/>
```

- `xRange` overrides `layout.xaxis.range` / `autorange`. awair's `formatForPlotly` strings work as is.
- `onXRangeChange` gets `[Date, Date]` on a date axis, in local wall-clock time (the same instants `new Date(x0)` gives from plotly's strings today), or `null` for a double-click (off here, with `doubleClick: false`). It fires only when the asked range differs from `xRange`. Scroll zoom goes through the same `plotly_relayout` path as a pan, but pltly's e2e covers pan and box zoom only, so check it by hand.
- After the drag ends, the axis shows whatever `xRange` the app renders next, even if that equals the `xRange` from before the drag. pltly owns the x axis' `uirevision` and changes it after each relayout along x, so the next `Plotly.react` applies `xRange`. That removes the stale-pan class above.
- `onRelayout` still fires with plotly's raw update, so the change can be incremental.
- Docs: pltly's README, "A controlled x range"; design notes: pltly's `specs/svg-backend.md`, "Controlled x range".

## Steps

1. Bump: add `"github": "runsascoded/pltly"` to `pltly` in `www/.pds.json` (ctbk's has it; awair's has only `gitlab`), then `pds gh pltly -r 37108ca6289dfa98482fd652916c1f079182fa20`. The current pin is GitLab `0ab01c4` (April, 153 pltly commits back). pltly's `check-consumer` on `www` (`tsconfig.app.json`) reports 0 new type errors, and 0 new failures across the 47 unit tests.
2. Repro first (TFFP): an e2e that, in Latest mode, pans right past the latest point and asserts the x range snaps back to Latest. Confirm it fails on the bump alone, before step 3.
3. In `<Plot>`: pass `xRange={xAxisRange}` and `onXRangeChange`; remove `xaxis.range` / `autorange` from the layout; replace `onRelayout={handleRelayout}` with an `onXRangeChange` handler that takes `[start, end]` as `Date`s (dropping the `as unknown as string` casts). `layout.uirevision: 'stable'` can stay for the y axes; pltly's x `uirevision` takes precedence on x.
4. Remove `ignoreNextRelayoutRef`.
5. Check visually after the bump. Things that changed in pltly since April and touch this chart:
   - `<Plot>` fits date-axis ticks by default (`fitTicks`), but only on axes whose `tickvals`, `tickmode`, `dtick` and `nticks` the app hasn't set. awair sets `tickvals` / `tickmode: 'array'` once it has data. Before data arrives, or if `tickvals` comes out empty, pltly's fitted ticks may show; pass `fitTicks={false}` to keep plotly's.
   - Pan, scroll-zoom, the range buttons, Latest toggle, and the OG-image mode (`isOgMode`).

## Not covered

- y ranges stay as they are (`createYAxisConfig`, auto-range floors). pltly has no controlled y range yet.
- The SVG backend (`backend={SvgBackend}`) takes the same `xRange` props, but doesn't support `scrollZoom`; staying on plotly is the right call for awair until it does.

[`37108ca`]: https://github.com/runsascoded/pltly/commit/37108ca6289dfa98482fd652916c1f079182fa20
[`AwairChart.tsx`]: ../../www/src/components/AwairChart.tsx
[`useTimeRangeParam.ts`]: ../../www/src/hooks/useTimeRangeParam.ts
[`latest-pan-clamp.spec.ts`]: ../../www/test/e2e/latest-pan-clamp.spec.ts
