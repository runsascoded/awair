# Drop plotly.js: render `<SvgBackend>` directly, typed by pltly's SVG schema

From the pltly session (`~/c/js/pltly`), 2026-12-28.

**Done, 2026-12-28**, on pltly dist `91a6181` (a type-only step past `bdb0777`, for `YAxisBase`). All of steps 1–6, with these differences:
- **`overlaying`:** `createYAxisConfig` returns a `YAxisBase` (what `yaxis` and `yaxis2` share; pltly exported it in `91a6181`), not a `YAxisLayout`, whose `overlaying` only takes `false`. The `yaxis2` call site adds `overlaying: 'y'`.
- **`Layout`:** not imported. The layout is written inline in the JSX, and `<SvgBackend>`'s props type it.
- **`config`:** a module-level `PLOT_CONFIG: SvgConfig`.
- **`formatForPlotly`:** renamed `formatLocal`.
- **`staleReload.ts`:** its example is now the lazy `jq-web` chunk (from `@rdub/file-tree`'s JSON view), the only lazy chunk left.
- **`ROADMAP.md`:** the dated 2025-11-28 measurement stays, with the current main-bundle size (888 KB) added.
- **`CLAUDE.md`:** also dropped its `Tooltip.tsx` line (deleted in `aa20fc2`).
- **Build:** no `factory-*` chunk. The JS has no plotly.js code (`plotly.js`, `newPlot`, `Plotly.`), but "plotly" still appears twice in pltly's own code: an error message citing plotly's `cleanRange`, and the `.js-plotly-plot .annotation` selector in `useOutsideDismiss`. Reported to pltly.
- **Checks:** `tsc -b` and eslint are clean, with 49 unit tests and 29 e2e tests passing. Screenshots of the local build (live data) and the live site match: two devices on two axes, the legend's hover fade, the floor toggle, and `?og` (which sets `window.chartReady`).

## Why

Since `b4b9c6e` the chart draws only with pltly's SVG backend, and no plotly.js is fetched. Yet awair still installs the plotly.js fork, builds a lazy `factory` chunk (about 660 KB) that nothing loads, and types the chart with plotly's types through `<Plot>`, hence the `as object` casts. This finishes the move: no plotly.js in `package.json`, the build or the types. hbt, path and ctbk have done the same (their `specs/done/pltly-svg-migration.md`).

## What pltly checked

`pnpm check-consumer` (pltly's script) on awair `aa20fc2` with pltly dist `bdb0777` (source `c7fa05f`): 0 new type errors (`tsconfig.app.json`) and 0 new unit-test failures. So the bump can land first, on its own.

One real catch along the way, now fixed in pltly (`7fa7393`): the script used to take `pltly/svg/modules` from awair's pinned copy, which made `modules={[pan]}` look like a type error against the build. awair's code was fine.

## Plan

1. **Bump pltly** to dist `bdb0777`: `"pltly": "https://github.com/runsascoded/pltly#bdb07775503f92609639f4a5fd98d02a55bcec48"`, or `pds gh pltly -r bdb07775503f92609639f4a5fd98d02a55bcec48`.
2. **Render `<SvgBackend>` itself.** `AwairChart.tsx:1062` passes `backend={SvgBackend}` to `pltly`'s `<Plot>`, whose props are typed with plotly's `Data` / `Layout` / `Config`. Render `<SvgBackend …>` from `pltly/react/svg` with the same props, minus `backend`. It takes all of them:
   - `modules`, `data`, `layout`, `config`;
   - `disableTheme`, `disableLegendHover`, `disableSoloTrace`;
   - `xRange`, `onXRangeChange`.

   Then the casts go:
   - `config`'s `satisfies SvgConfig as object` (`:1110-1114`) becomes a plain `SvgConfig`, and its comment (`:1108-1109`) goes.
   - `unifiedhovertitle`'s `as object` spread (`:1082`) becomes a plain key: the SVG `XAxisLayout` declares it.
3. **Types from `pltly/svg`**, not plotly's:
   - `import type { Layout, ScatterTrace, YAxisLayout } from 'pltly/svg'`.
   - Drop `import type { Data } from 'plotly.js'` and `DataWithZorder` (`:27-30`); nothing sets `zorder`.
   - Type `traces` (`:623`) as `ScatterTrace[]` and drop the `as DataWithZorder` casts (`:746`, `:775`, `:793`, `:839`, `:858`, `:888`, `:900`, `:925`). Those casts would hide exactly the mismatches the types are there to catch.
   - Give `createYAxisConfig` (`:960-973`) a `YAxisLayout` return type.
   - These are the types strict mode checks at runtime, so `tsc` now catches what it would throw on.
4. **Imports off the `pltly` root.** The root entry re-exports `pltly/react`, whose types import plotly.js. Every other entry is plotly-free.

   | Where | Now | Becomes |
   |---|---|---|
   | `AwairChart.tsx:2` | `generateDateTicks`, `Plot`, `useTheme` from `'pltly'` | `generateDateTicks` from `'pltly/plotly'`, `useTheme` from `'pltly/react/svg'`, no `Plot` |
   | `useMultiDeviceAggregation.ts:1-5` | `flattenDateAll`, `useMultiSeriesAggregation`, `WindowConfig` from `'pltly'` | `flattenDateAll`, `WindowConfig` from `'pltly/core'`; `useMultiSeriesAggregation` from `'pltly/react/svg'` |
   | `useDataAggregation.ts:2-10` | `aggregate`, `flattenDateAll`, `rollingRaw`, `TIME_WINDOWS`, `findOptimalWindow`, `getValidWindows`, `WindowConfig` from `'pltly'` | all from `'pltly/core'` |
   | `main.tsx:1` | `PlotlyProvider` from `'pltly'` | gone (below) |

5. **Remove plotly.js:**
   - `main.tsx:25-29`, `:34`, `:38`: `loadPlotly` (the `plotly.js/factory` import) and the `<PlotlyProvider>` wrapper.
   - `vite-env.d.ts:3-11`: the `plotly.js/factory` module declaration.
   - `vite.config.ts:22-29`: the `resolve.alias` entries. Nothing imports either name, so they're already dead. Keep `build.sourcemap`, but reword its comment (`:15-17`), which cites the plotly chunk.
   - `package.json`: `plotly.js` (`:39`) and `@types/plotly.js` (`:62`). Also `.pds.json`'s `plotly.js` entry.
6. **Stale mentions.** These are comments and docs only.
   - `AwairChart.tsx`: `:37`, `:556` (the wheel gate now gates the SVG backend's zoom), `:577-581` (the auto-ticker is pltly's), `:725-733` (the `uid` rationale is plotly's d3 join; the SVG backend ignores `uid` and keys traces by index, and nothing in awair reads it, so the `uid` helper and every trace's `uid` can go), `:865`.
   - `CustomLegend.tsx:100`.
   - `deviceRenderStrategy.ts:6`, `:10`, `:157`.
   - `useMultiDeviceAggregation.ts:74`, `:80`, `:177`.
   - `AwairChart.test.ts:85`.
   - `lib/staleReload.ts:13`: its example is the plotly chunk. The self-heal itself still matters for any lazy chunk.
   - `src/styles/_chart.scss:44`: the orphan `.plot-react` rule.
   - `www/README.md:3`, `:53`; `CLAUDE.md:206`; `www/ROADMAP.md:195`.
   - `formatForPlotly` (`utils/dateFormat.ts:18`) is plotly in name only. Renaming it (e.g. `formatLocal`) is optional.

## Acceptance

- **Build:** `pnpm build` emits no `factory-*` chunk, and nothing in `dist/` mentions plotly.
- **Types:** `tsc -b` passes with `plotly.js` and `@types/plotly.js` uninstalled, and `rg "plotly\.js" www/src` finds nothing.
- **e2e:** passes unchanged (`touch.spec.ts`, `latest-pan-clamp.spec.ts`, `tooltips.spec.ts`, `hotkey-editing.spec.ts`). They already select pltly's SVG DOM.
- **Screenshots:** OG / screenshot capture still waits on `window.chartReady` and renders as before (`?og`).
- **The chart behaves as now:**
  - drag-pan and ⌘/ctrl+wheel zoom, with Latest-mode clamping;
  - touch scrub, two-finger pan and pinch, double-tap to Latest;
  - unified hover with its title;
  - the custom legend's hover fade;
  - the "≥ floor" y ranges.

## When something throws

Strict mode throws `UnsupportedFeatureError`, naming the attribute; now `tsc` should catch most of these first. Don't work around it in awair: message the pltly session with the error and the `file:line` that sets it.
