# `tk-tooltip` in place of `www/src/components/Tooltip.tsx`

**Done, 2026-12-27**, on tk's `dist` `7792415`. Its `a8db40e` answered the three questions at the end:
- **Widths:** `Tooltip` takes `maxWidth` now, so awair's 7 `maxWidth` props stay as they were; step 6 isn't needed.
- **Line height:** `--tk-tip-line-height: 1.6` on `:root` keeps awair's spacing.
- **z-index:** `--tk-tip-z` defaults to 10000, so awair doesn't set it.
- **Step 9 (`cell`) skipped:** the table's tips stay above their values.
- **Dropped refs:** tk warns in development when a child drops the tip's ref. In `a8db40e` the warning never fired under Vite, since tk checked `typeof process` and `process` doesn't exist in the browser; `7792415` fixed that. Without step 4, the dev server now logs it for both `≥floor` buttons; with step 4, no tip logs it.
- **Tests:** `test/e2e/tooltips.spec.ts` covers the `≥floor` tip (it fails without step 4), the modal's Import tip (6 px above, centered) and `SpeedDial`'s tip. The full e2e suite (29) and vitest (49) pass.

From the tk session (`~/c/hccs/tk`), 2026-12-27. awair is in tk to check that its packages don't only suit HCCS's sites. This spec covers `tk-tooltip` only. It follows path's adoption ([path's spec][path-spec]), which is done.

## Context

`tk-tooltip` ([README][tk-tooltip]) was built from six sites' tooltips, awair's among them. It's one component, `Tooltip`, with options for what the copies did differently: `interactive`, `pinnable`, `cell`, `mouseOnly`, `arrow`, plus `TooltipGroup`. It also has `AnchorTooltip` and `TitleTooltip` for use-kbd's `SpeedDial` and `ShortcutsModal` slots. Where the copies differed by accident, tk picked one behavior: an 80 ms delay, `top` placement, opening on keyboard focus but not on a click's focus, and a width cap that yields to the room left in the viewport. It's published on tk's `dist` branch. The pin below is `567bcac` (2026-12-27), whose `Tooltip` returns a `ReactElement`, which React 18 apps need. awair is on React 19, so the return type doesn't matter here.

## What awair gains

- **Shortcuts-modal tips appear next to what they describe.** Today they all open in the page's top-left corner (bug 1 below).
- **A child's own `ref` no longer replaces the tip's.** No awair call site passes one yet (bug 2).
- **Tips that can be moved into:** `interactive` lets the pointer reach the `<KbdModal />` key inside three info tips, which can't be clicked today (bug 3).
- **`SpeedDial` gets real tips** (`AnchorTooltip`) instead of native `title`s.
- **Long tips wrap at the room left in the viewport**, not only at 300 px.
- **The look is CSS variables**, not inline styles.
- **Options awair can use where they fit:** `cell` for the data table's columns (step 9), `pinnable` for phones.

Separately, one bug isn't in the tooltip and so isn't fixed by the package: the `≥floor` buttons' tips never open (bug 4). Step 4 fixes it in `HoverableToggleButton`.

## awair's tooltips today

29 `<Tooltip>`s in 8 files, plus one use-kbd slot. All paths are under `www/src/components/`.

| File | Uses | Targets | With tk |
|---|---|---|---|
| `AggregationControl.tsx` | 1 | `span.info-icon` (`:57`); the tip contains `<KbdModal />` (`:55`) | `interactive` |
| `CustomLegend.tsx` | 4 | Two metric `<select>`s (`:218`, `:353`), two `HoverableToggleButton`s (`:241`, `:341`) | plain, after step 4 |
| `DataTable.tsx` | 13 | Six pagination `<button>`s, disabled at either end (`:258`–`:368`); `span.page-info`, whose tip has `<p>`s (`:306`); six `span.help-cursor` in `<td>`s with `maxWidth={200}` (`:390`–`:441`) | plain; `cell` for the six cells (optional) |
| `DevicesControl.tsx` | 6 | Two `span.info-icon` (`:116`, `:181`), two `<label>`s (`:129`, `:145`), a `<select>` (`:165`), `span.age` (`:278`) | plain |
| `groupRenderers.tsx` | 2 | `span.tooltip-trigger` in the shortcuts modal's rows (`:12`, `:17`) | plain |
| `MeasurementGapOverlay.tsx` | 1 | An SVG `<rect tabIndex={0}>` with its own pointer and focus handlers, and `maxWidth={360}` (`:32`) | plain, with a `tipProps` class (step 6) |
| `RangeWidthControl.tsx` | 1 | `span.info-icon` (`:65`); the tip contains `<KbdModal />` (`:56`) | `interactive` |
| `SmoothingControl.tsx` | 1 | `span.info-icon` (`:39`); the tip contains `<KbdModal />` (`:37`) | `interactive` |
| `App.tsx` | 2 slots | `ShortcutsModal`'s `TooltipComponent={KbdTooltip}` (`:350`). `SpeedDial` (`:327`) has no `TooltipRenderer`, so it uses native `title`s | `TitleTooltip`; `AnchorTooltip` |

Not in scope:
- **The Health page's shard tips** belong to pyrmts-react's `CoverTimeline`, which has its own floating tip (`.tt-tooltip`, `HealthPage.scss:401`–`432`) and no slot for one. Leave them.
- **`@rdub/file-tree`'s `tooltipRenderer`** ([`17a0d03`][ft-slot], 2026-12-21) is newer than awair's pin (`314d696`), so the `/files` tree's controls keep their native `title`s. After a file-tree bump, `tooltipRenderer={Tooltip}` covers them. That's a separate change.
- **Native `title`s that could become tips later:** `DevicesControl.tsx:188`, `:201`, `:214` (Hue/Saturation/Lightness labels); `ExamplesBar.tsx:47`; `HealthPage.tsx:145`, `:150`, `:238`, `:298`, `:304`, and its four `<th title>`s (`:214`–`:217`, a fit for `cell`). The mobile `≥floor` buttons (`CustomLegend.tsx:210`, `:311`) also have `title`s, which a touch never shows.

## Bugs in awair's copy

These were checked on the live site, https://air.rbw.sh, at 1400×900 in headless Chromium, and then against a scratch build with this spec applied (see Checks).

1. **Tips in the shortcuts modal open in the page's top-left corner.** `KbdTooltip` (`Tooltip.tsx:31`–`37`) wraps each target in `<span style={{ display: 'contents' }}>` (`:34`). That span has no box, so Floating UI measures it as 0×0 at the origin.
   - **What users see:** press `?` and hover Export, Import or Reset, or one of the 16 `#`/`##` placeholder keys. The tip appears at x=0, y=5, while the Import button is at (662, 768).
   - **With tk's `TitleTooltip`:** each tip opens 6 px above its target.
2. **A child's `ref` replaces the tip's (React 19).** `Tooltip.tsx:68` builds `{ ref: refs.setReference, ...(children.props) }`. On React 19 a child's `ref` is in its `props`, so a child with one overwrites `refs.setReference`. Floating UI then has no reference element.
   - **What users would see:** the tip opens at the page's top-left. It also doesn't close when the pointer leaves, since `useHover` adds its `mouseleave` listener to the reference element. Only Escape or a click elsewhere closes it.
   - **Latent:** none of the 29 call sites passes a child with a `ref`, so users don't see this today. I confirmed it by reading the code and Floating UI's `useHover` (0.27.16), not in a browser.
   - **With tk:** `Tooltip` merges the child's ref with its own and applies the merged ref last.
3. **The `<KbdModal />` key in three info tips can't be clicked.** use-kbd's `Kbd` is `clickable` by default, but awair's tip closes as soon as the pointer leaves the `?` icon. These are the tips at `AggregationControl.tsx:55`, `SmoothingControl.tsx:37` and `RangeWidthControl.tsx:56`. tk's `interactive` lets the pointer move into the tip (step 7). This is from reading the code; I didn't click the key in a browser.
4. **The desktop `≥floor` buttons' tips never open.** This one is not fixed by tk. `CustomLegend.tsx:241` and `:341` wrap a `HoverableToggleButton`, which takes only its named props (`HoverableToggleButton.tsx:34`–`42`) and renders a `<button>` with its own handlers (`:80`–`90`). The tip's ref and its hover, focus and `aria-describedby` props never reach the DOM.
   - **What users see:** hovering the `≥0` button next to either metric select shows no tip. On the live site, 0 tips opened.
   - **tk alone doesn't help:** its README says a single element child "has to pass the ref on to a DOM element." In the scratch build without step 4, 0 tips opened. With step 4, "Floor ≥0 (a to toggle); double-click to edit" opened above the button.

Not bugs, but worth knowing:
- **Keyboard focus:** awair's copy already opens on keyboard focus and not on a click's (Floating UI's `useFocus` defaults to `visibleOnly`). tk does the same.
- **Info icons can't be focused:** the five `span.info-icon`s have no `tabIndex`, so keyboard users can't open those tips. tk adds a `tabIndex` only to the span it wraps around non-element children, not to an element child, so step 8 adds one.
- **Disabled buttons:** tk's README warns that a disabled `<button>` gets no pointer events in some browsers. In Chromium, the disabled pagination buttons (`DataTable.tsx:258`–`368`) still opened their tips, both on the live site's copy and with tk. I didn't check Firefox or Safari.

## Steps

All paths are under `www/`.

1. **Pin the package, and move `@floating-ui/react` to the version tk uses**, so there's one copy of it:
   ```bash
   pnpm add "https://github.com/hudcostreets/tk#f61e2c36805da86604c382e7e1805ce69ff23e44&path:/js/packages/tk-tooltip" "@floating-ui/react@^0.27.20"
   ```
   - **Effect:** `package.json` gets `"tk-tooltip": "github:hudcostreets/tk#567bcac…&path:/js/packages/tk-tooltip"`, and `@floating-ui/react` goes from `^0.27.13` (`:32`) to `^0.27.20`. The lockfile change is limited to `@floating-ui/{core,dom,react-dom,react,utils}` (+44/−27 lines).
   - **Why:** without the bump, tk brings `0.27.20` beside awair's `0.27.16`.
   - **Don't use `pnpm update @floating-ui/react`:** it also re-resolved about 200 unrelated lockfile entries (`@aws-sdk/*`, `@smithy/*`, …).
2. **`src/App.tsx`:**
   - Below `import 'use-kbd/styles.css'` (`:7`), add `import 'tk-tooltip/style.css'`.
   - Replace `import { KbdTooltip } from './components/Tooltip'` (`:15`) with `import { AnchorTooltip, TitleTooltip } from 'tk-tooltip'`. eslint's `import/order` places it after `react-icons/md`.
   - Change `<SpeedDial actions={[` (`:327`) to `<SpeedDial TooltipRenderer={AnchorTooltip} actions={[`.
   - Change `TooltipComponent={KbdTooltip}` (`:350`) to `TooltipComponent={TitleTooltip}`.
3. **`src/main.tsx`:** wrap `<App authReturn={authReturn} />` (`:34`) in `<TooltipGroup>` from `tk-tooltip`. Once one tip is open, moving to a neighbor opens it at once, so scanning the pagination row or a table column doesn't wait 80 ms at each.
4. **`src/components/HoverableToggleButton.tsx`:** pass the ref and any other props on to the `<button>`, and call any handler passed in after the component's own:
   ```tsx
   import { useState, useEffect, type ButtonHTMLAttributes, type ReactNode, type Ref } from 'react'
   // in `HoverableToggleButtonProps`:
     ref?: Ref<HTMLButtonElement>
   // signature:
   export function HoverableToggleButton({
     value, onChange, onDisplayChange, onDoubleClick, children, className = '', title, ref, ...rest
   }: HoverableToggleButtonProps & Omit<ButtonHTMLAttributes<HTMLButtonElement>, keyof HoverableToggleButtonProps>) {
   // render:
       <button
         {...rest}
         ref={ref}
         className={classes}
         onClick={e => { handleClick(); rest.onClick?.(e) }}
         onDoubleClick={onDoubleClick}
         onMouseEnter={e => { handleMouseEnter(); rest.onMouseEnter?.(e) }}
         onMouseLeave={e => { handleMouseLeave(); rest.onMouseLeave?.(e) }}
         title={title}
       >
   ```
   The tooltip passes `onMouseLeave` (from `useFocus`), so the button must call it, not just its own handler.
5. **Delete `src/components/Tooltip.tsx`.** In the 8 files, change `import { Tooltip } from './Tooltip'` to `import { Tooltip } from 'tk-tooltip'`:
   - `AggregationControl.tsx:3`
   - `CustomLegend.tsx:4`
   - `DataTable.tsx:4`
   - `DevicesControl.tsx:2`
   - `groupRenderers.tsx:2`
   - `MeasurementGapOverlay.tsx:2`
   - `RangeWidthControl.tsx:2`
   - `SmoothingControl.tsx:3`

   Then run `pnpm lint --fix`. It fixes the 7 `import/order` errors this leaves, by moving the import before `use-kbd` or local imports.

   There's no wrapper to keep, unlike path's: awair sets nothing on every tip that CSS can't.
6. **Widths.** tk has no `maxWidth` prop (question 1 below).
   - **Data table:** drop `maxWidth={200}` from `DataTable.tsx:390`, `:401`, `:410`, `:420`, `:430`, `:439`. Those tips ("±σ: 30.9 - 30.9 %", a full date) are about 130 px wide, so the site-wide 300 px changes nothing.
   - **Gap tips:** in `MeasurementGapOverlay.tsx:32`, replace `maxWidth={360}` with `tipProps={{ className: 'hp-gap-tip' }}`. Add `.hp-gap-tip { --tk-tip-max-width: 360px; }` at the top level of `HealthPage.scss`, not under `.health-page`, since the tip is in a portal under `<body>`.
7. **`interactive`** on the three tips that contain `<KbdModal />`:
   - `AggregationControl.tsx:50`
   - `SmoothingControl.tsx:33`
   - `RangeWidthControl.tsx:64`
8. **`tabIndex={0}`** on the five `span.info-icon`s, so keyboard focus opens their tips:
   - `AggregationControl.tsx:57`
   - `DevicesControl.tsx:116`, `:181`
   - `RangeWidthControl.tsx:65`
   - `SmoothingControl.tsx:39`
9. **Optional: `cell`** on the six table-cell tips (`DataTable.tsx:390`–`:441`). The whole `<td>` becomes the target, so a column of tips leaves no gaps. The tip then goes to the right of the cell, where it doesn't cover the next row; it isn't above the value. In the scratch build, a cell ending at x=803 got its tip at x=809. Your call.
10. **Styles, in `src/styles/_tooltip.scss`.** Rename `.tooltip-content` (`:2`) to `.tk-tip`, keeping its `ul`/`p` rules: five tips contain lists or paragraphs. Add the following on `:root`. Tips are in a portal, and awair's tips look the same in both themes, so one selector covers both:
    ```scss
    :root {
      --tk-tip-bg: rgba(0, 0, 0, 0.9);
      --tk-tip-fg: white;
      --tk-tip-border: transparent;
      --tk-tip-shadow: none;
      --tk-tip-padding: 6px 10px;
      --tk-tip-font-size: 13px;
      --tk-tip-max-width: 300px;
      --tk-tip-z: 10000;
    }
    ```
    `--tk-tip-z: 10000` is needed, not just today's value. use-kbd's modals sit at z-index 9990–9999, and two tips live inside the shortcuts modal (`groupRenderers.tsx`). At tk's default of 1100 they'd be hidden behind it.

    To follow the theme instead, map the variables to awair's own, as `_kbd.scss` does for use-kbd: `--tk-tip-bg: var(--bg-secondary)`, `--tk-tip-fg: var(--text-primary)`, `--tk-tip-border: var(--border-secondary)`. Your call.

    Nothing else to delete: the inline styles go with `Tooltip.tsx`. Leave `.tt-tooltip` alone (pyrmts-react's).
11. **Tests.** No e2e test selects a tooltip today: `test/e2e/` has no `tooltip`, `.tooltip-content` or `role=tooltip` selectors, so none need updating. Add `test/e2e/tooltips.spec.ts`, which would have caught bugs 1 and 4:
    - Hover `.legend-metric-left .range-mode-btn` and expect `getByRole('tooltip')` to match `/\(a to toggle\); double-click to/`. The text depends on the auto-range state. This fails before step 4.
    - Press `?`, hover the modal's Import button (`.kbd-footer-btn`, text `Import`), and expect the tip's box to be within ~50 px above the button. This fails before step 2.
    - Hover the `SpeedDial`'s main button and expect a tip with the text `Open command palette`.

## What changes for users

- **An 80 ms hover delay** before a tip opens; awair's had none. With the `TooltipGroup` (step 3), a neighbor opens at once once one tip is open.
- **Shortcuts-modal tips** sit by their targets, the `≥floor` tips show, and `SpeedDial` gets styled tips.
- **The three info tips with `<KbdModal />`** stay open while the pointer moves into them.
- **Text is a little tighter.** tk sets `line-height: 1.4`, where awair's tips inherited `1.6` from `body`. Measured on the metric select's tip, the line height goes from 20.8 to 18.2 px. tk also draws a 1 px border, transparent here, so each tip is 2 px larger. Everything else measured the same in both: background, color, padding, font size, radius, shadow, z-index and max width.

## Checks

What I ran in a scratch worktree (`tmp/wt-tk`, since removed), with steps 1–6, 9 and 10 applied (not 7, 8 or 11):
- **Build:** `tsc -b` passed (it also passed before the change), `eslint src` passed after `--fix`, and `pnpm build` passed.
- **Probe:** a Playwright script ran against the live site (today's copy) and against `vite --port 5159` from the worktree, at 1400×900 in Chromium. It hovered the left `≥floor` button, the left metric select, the X-grouping `?`, a disabled pagination button, a table cell, the `SpeedDial`, the modal's `Auto-range ⓘ`, Export, Import and a `#` placeholder. For each it recorded whether a `role=tooltip` opened and the boxes of tip and target. The results are in "Bugs" above.
- **Look:** I compared the tip's computed styles in both runs, under `colorScheme: 'light'` and `'dark'`. awair's `data-theme` stayed `dark` both times, so I didn't see the light theme. The tip variables don't depend on the theme, though.

What I didn't run:
- awair's e2e or vitest suites.
- Firefox or Safari.
- A phone viewport.
- Clicking `<KbdModal />` inside an `interactive` tip.
- The Health page's gap tips.
- Bundle size.

Acceptance:
- `pnpm build`, `pnpm lint`, and the e2e suite, including the new `tooltips.spec.ts`, pass.
- In Chrome, in both themes, these tips look as before:
  - the legend's selects and `≥floor` buttons;
  - the five info `?`s;
  - the devices panel;
  - the pagination row and table cells;
  - the shortcuts modal: footer buttons, placeholders, `Auto-range ⓘ` and `None ⓘ`;
  - `SpeedDial`;
  - `/health`'s gap bands.
- Clicking `<KbdModal />` in the X-grouping tip opens the shortcuts modal.

## Questions for tk

1. **Per-tip width.** awair set `maxWidth` on 7 of its 29 tips: 200 px ×6 and 360 px ×1. This spec drops the 200s and gives the 360 a `tipProps` class. Should `Tooltip` take a width prop, or is a class the intended route?
2. **A child that drops the ref fails silently** (bug 4). Should `Tooltip` warn in development when it opens with no reference element attached?
3. **Line height.** tk sets `line-height: 1.4` with no variable for it, where awair's tips inherited `1.6`. Is it worth a `--tk-tip-line-height`?

[tk-tooltip]: https://github.com/hudcostreets/tk/tree/main/js/packages/tk-tooltip
[path-spec]: https://github.com/hudcostreets/path/blob/main/specs/done/tk-tooltip.md
[ft-slot]: https://github.com/runsascoded/file-tree/commit/17a0d03
