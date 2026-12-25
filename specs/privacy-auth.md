# Privacy / auth for the Awair dashboard

Requested by Ryan, 2026-12-14; scope decided 2026-12-18. Make `air.rbw.sh` safe to keep public without leaking home-occupancy patterns, by making the `awair-serve` worker auth-aware (via `oa/auth`) and gating the **CO₂ metric** for anonymous viewers. Everything else — all devices, all other metrics, full resolution, full history — stays public.

## Motivation / threat model (grounded in the real data)

The dashboard is fully public, per-minute, forever. The sharp leak is **presence inference**. We checked this empirically against 3.5 days of BR (bedroom) + Desk at ~3-min resolution:

- **CO₂ is the clean presence signal.** It tracks occupancy directly: high overnight (sleeping ~1000–1300 ppm), and e.g. a drop to ~600 on the morning of 12-16 across *both* sensors = the apartment emptied. Sleep schedule and "left this morning" are plainly readable.
- **PM2.5/PM10 are inert here** — flat 0–2 µg/m³ the whole window. The "cooking spike" vector doesn't exist for a bedroom/desk (no kitchen plume). So PM leaks nothing *at current sensor placements*.
- **Temp = HVAC**, stable; not a reliable presence tell. **Humidity** is a weak, lagged CO₂-shadow (overnight respiration rise). **VOC** is high and noisy (Desk baseline 1000–3400 ppb), not a clean read.

So **gating CO₂ alone removes ~90% of the exploitable presence signal** — Ryan's call ("it at least removes 90% of what I'm worried about"). Residual (humidity overnight rise; a multi-week everyone-away flatline across all metrics) is weak and/or rare, and the building's physical security (virtual doorman + cameras, usually-occupied) already dominates the threat model. Humidity-gating and the resolution/recency/device knobs below are **deferred**, not in v1.

## Current architecture — one choke point (good news)

Everything the FE reads goes through the **`awair-serve` worker**; there is no direct raw-data path to defend separately:

- FE data: `pyrmtsSource` → `GET /q`; `/devices`, `/health` via `awairService`. The old direct-S3 `HyparquetSource` was **retired** (`dataSource.ts`).
- Raw shards: `GET /files/list` + `/files/get` (`@rdub/file-tree` over the R2 `PYRAMID` store, restricted to `pyramid/`).
- R2 `awair` bucket: bound to the worker only; **no public `r2.dev` URL / custom domain** in `cfw/serve/wrangler.toml` (verify once in the CF dashboard — see checklist).

So gating the one worker gates all data. No R2 ACL surgery.

## Policy (v1)

**Gate exactly one thing: the CO₂ metric, for anon.**

- Anon `/q` responses **omit** the `co2_n`/`co2_sum`/`co2_sumsq` columns; every other metric (temp, pm10, pm25, humid, voc) returns at full resolution and full history, for **all four devices** (Gym 17617, BR 137496, Desk 136824, RT BR 137506).
- Full level (Ryan + allowlist) → CO₂ included, nothing else changes.
- Raw `/files/*` contains CO₂ and can't be column-stripped on the fly → **anon `/files/*` → 401** (power-user tool; anon still gets every non-CO₂ metric via `/q`).

**Deferred knobs** (parametrize so they're easy to add, but off in v1): humidity-gating, a resolution/bucket floor, a recency delay, per-device scope. Add if the threat model changes (e.g. adding a *kitchen* sensor where PM/VOC *would* spike makes a resolution floor worthwhile).

## Mechanism

### A. Topology — same-site cookie, auth in the worker

Cookies are the constraint. `oa/auth` sessions are HMAC **cookies**; a cookie set on `awair-serve.ryan-0dc.workers.dev` and read from `air.rbw.sh` is a **third-party cookie** → blocked by current browsers. Fix: give the worker a **same-site custom domain under `rbw.sh`** (e.g. `api.air.rbw.sh`) so `air.rbw.sh` → `api.air.rbw.sh` is same-site (same eTLD+1 `rbw.sh`) → `SameSite=Lax` cookies flow. The gate lives **in the worker** (it already has the `DB` D1 binding + all serve logic — minimal change; no Pages-Functions auth, no proxy hop, no Workers+Assets migration).

- The worker gates every request regardless of hostname, so the old `*.workers.dev` URL stays reachable but is simply treated as **anon** (no cookie) → CO₂-stripped. No bypass.
- FE repoints its API base from `*.workers.dev` to `https://api.air.rbw.sh`.
- Sign-in is RAC's broker (`https://auth.rbw.sh`, `~/c/rac/auth`), where the worker is client `awair` with callback `https://api.air.rbw.sh/api/auth/oa/callback`; after sign-in the worker sets its host-only cookie and redirects back to `air.rbw.sh`. (Until 2026-12-25 this was the worker's own Google client; see "Sign-in via the RAC broker" below.)

### B. `oa/auth` wiring in the worker

- **Pin**: `"@open-athena/auth": "github:Open-Athena/auth#4309b306aa8f232dc65a61edb05369b00acc6379"` (dist branch, current latest — same as 380nwk ships).
- **Gate** (built once per request): `createGate({ store: d1GrantStore(env.DB), secret: env.SESSION_SECRET, cookieName: 'awair_session', adminEmails, policy })`, reusing the existing `awair-cascade` D1. Apply oa/auth's migrations to it (`migrations_dir = node_modules/@open-athena/auth/migrations`; `wrangler d1 migrations apply`).
- **Level check** (once per request): `const auth = await gate.authenticate(req)` → `authLevel = auth ? 'full' : 'anon'` (Ryan + allowlist resolve to `full`; everyone else → `anon`). Threaded into `/q`, `/files/*`, and inherited by the dOGI renderer (anon).
- **Allowlist + request-access** via policy: `policy: firstMatch(adminPolicy(adminEmails), allowlistPolicy(d1Allowlist(env.DB)))` — `ADMIN_EMAILS` (you) always full; the D1 allowlist holds any additional share emails. A signed-in email that's *not* allowlisted is **denied** but recorded as a **pending-auth** request (oa/auth's built-in flow) for Ryan (admin) to approve — this is the backend for the FE "Request access" affordance.
- **Routes the worker mounts**: `authRoutes(gate, { basePath: '/api/auth' })` + the broker sign-in (`oaStart`/`oaCallback` from `@open-athena/auth/oa-login`, at `/api/auth/oa` and `/api/auth/oa/callback`). No email sign-in in v1.
- **Secrets/bindings**: existing `DB`; vars `ADMIN_EMAILS`, `FE_ORIGIN`, `OA_LOGIN_ISSUER` (`https://auth.rbw.sh`), `OA_LOGIN_CLIENT_ID` (`awair`); secrets `SESSION_SECRET`, `OA_LOGIN_CLIENT_SECRET`.

### C. Anon CO₂ strip on `/q`

In the `/q` branch:

- Compute `authLevel` once (§B).
- `full` → current behavior, CO₂ included.
- `anon` → **delete `co2_n`/`co2_sum`/`co2_sumsq` from every returned record.** Everything else (device, range, resolution, recency, other metrics) is unchanged — no device gate, no bucket floor, no recency clamp in v1.
- **Caching:** `serveQueryWithCache` caches the *full* computation; strip CO₂ on egress per-request for anon (so one cache entry serves both). Do **not** let an anon-stripped body get cached and later served to a full user — strip after cache retrieval, or key the cache on `authLevel`.

### D. `/files/*` gating

Raw shards embed CO₂ and can't be column-filtered on the fly → anon `/files/list` + `/files/get` → **401**. Full level → unchanged. (Anon loses the raw-shard browser but keeps every non-CO₂ metric via `/q`.)

### E. dOGI — inherits the envelope for free

`www/functions/og.ts` is a `workers-og`/Satori card (not a browser screenshot) that renders from live pyrmts data via `_lib/og-chart.fetchDeviceSeries()`, which fetches `/q` **server-side with no user cookie** → always `anon`. So:

- An OG card for any non-CO₂ metric → renders normally (that data stays public).
- An OG card whose metric is **CO₂** → the series comes back empty (stripped) → render the existing **headline-only fallback** (or a "sign in to view CO₂" card). No data leaks.

Needed: (1) verify `fetchDeviceSeries` sends no privileged token and points at the gated origin (`api.air.rbw.sh`); (2) make the CO₂-metric OG case fall back gracefully instead of drawing an empty axis. No new rendering engine work.

### F. FE changes (`www`) — the CO₂ lock UX

The plan as written; the build differs in places (broker sign-in in place of `SignInPanel`, the locked CO₂ option opening the modal): see "FE (as built)" below.

CO₂ is a selectable Y-axis metric (`YAxesControl` / `useMetrics`, and a hotkey in `hotkeyConfig.ts`). For anon, make CO₂ **unavailable but invitingly so**, with a single unified sign-in/request-access flow reachable two ways:

- **Viewer awareness:** `useWhoami` (oa/auth) tells the FE whether the user is `full` or `anon`; drives whether CO₂ is enabled. Add a `WhoamiChip`/sign-in affordance in the chrome (SpeedDial or header).
- **Disabled CO₂ control + tooltip:** in the metric selector, render the CO₂ option **disabled** for anon, with an `@floating-ui/react` tooltip (rTT, per house style — not a native title) containing two links: **Log in** and **Request access**. Both open the same modal (below).
- **Keyboard action → same modal:** the hotkey that would select/toggle CO₂ instead opens that modal for anon (don't silently no-op).
- **One `<AccessModal>` for both paths:** wraps oa/auth's `SignInPanel`. Explains CO₂ needs access; **Log in** = Google sign-in; if the signed-in email isn't allowlisted, `SignInPanel`/`deniedEmail` surfaces the **Request access** state (creates the pending-auth request from §B). The TT's two links just open this modal (Request access can deep-link to its request state). Same component, same flow, whether reached from the tooltip links or the keyboard shortcut.
- **On unlock:** after a `full` session is established, CO₂ becomes selectable and `/q` re-fetches include it (React Query invalidation). Denied users see an "access requested" state until Ryan approves.
- **Default anon view:** if CO₂ is in the selected/URL metrics for an anon user, drop it and show the disabled control rather than plotting an empty axis.

## Rollout / back-compat

- Full level = exact current behavior (CO₂ present, `/files` open, no clamp). The only anon-visible change is "CO₂ is behind sign-in."
- Ship worker-side gating + FE lock UX together (a deployed gate without the FE handling leaves a dead CO₂ axis for anon).
- Verify: (1) R2 bucket truly has no public URL; (2) anon `/q` omits `co2_*`, includes all other metrics at full res; (3) full-level `/q` includes `co2_*`; (4) anon `/files/get` → 401; (5) the CO₂ control shows disabled + TT for anon and both TT links + the hotkey open the same `<AccessModal>`; (6) Google sign-in → allowlisted unlocks CO₂; non-allowlisted → request-access recorded; (7) dOGI: non-CO₂ metric renders, CO₂ metric falls back.

## Relationship to sibling work

- **380nwk adoption** (`specs/` in `380nwk/www`, separate): the Gym view that lands there sits behind that site's own `oa/auth` gate; if it ever surfaces CO₂ it should reuse this same metric-gate idea.
- **S3→R2 cutover** (`3a24489`): **not orthogonal after all — it's a prerequisite for the privacy goal.** The Lambdas' monthly parquet in `s3://380nwk/awair-<id>/<YYYY-MM>.parquet` is still anonymously readable (2026-12-25: range GET of `awair-137496/2026-12.parquet` → 206; bucket listing → 403, but keys are documented and device ids are public via `/devices`). Those files carry per-minute CO₂, so the worker gate alone protects nothing. Closing it means ending public read on the `awair-*` prefixes (bucket policy) once nothing public depends on them, which the cutover enables. Already-public history can't be recalled.

## Implementation notes (worker-side, as built)

Refinements discovered while wiring `cfw/serve` (2026-12-19):

- **Reuse cascade D1 but isolate migration tracking.** oa/auth tables live in the same `awair-cascade` D1 as cascade's pyrmts tables, but `wrangler.toml` tracks auth migrations in a dedicated **`migrations_table = "auth_migrations"`** so `wrangler d1 migrations apply` here never collides with cascade's own `d1_migrations`. (380nwk uses a *separate* `*-auth` DB; we reuse, per spec, with this isolation.)
- **`hyparquet` override.** Adding `@open-athena/auth` forced a full re-resolve that tried to fetch a yanked `hyparquet@1.31.1-dist.d999e10` (phantom — in no real manifest). Pinned `pnpm.overrides.hyparquet = "1.26.0"` (the version the live deploy already runs) to keep the graph stable.
- **Credentialed CORS (extends the spec).** Cookie auth needs the FE's `fetch(credentials:'include')`, which forbids `Access-Control-Allow-Origin: *`. `corsHeaders` now echoes the specific origin (`air.rbw.sh` / localhost, via `credentialedOrigin`) + `Access-Control-Allow-Credentials: true` + `Vary: Origin`; other origins keep the public `*` (non-credentialed). `/q` + auth responses are `cache-control: no-store`.
- **Cross-origin sign-in redirect.** oidc keeps `?next=` same-origin (anti-open-redirect), but the callback lands on `api.air.rbw.sh` and must return to `air.rbw.sh`. `retargetRedirect` repoints the final redirect's origin to `FE_ORIGIN` (fixed, no open-redirect risk), preserving path + query (so `?denied=<email>` reaches the FE). Session cookie stays host-only on `api.air.rbw.sh` and flows on same-site fetches.
- **Anon fast path.** `authLevel` short-circuits to `anon` when no `awair_session=` cookie is present — no gate build, no D1 hit, no `SESSION_SECRET` needed for the (vast majority) anon traffic; any error degrades closed to `anon`.
- Pure gating helpers (`stripCo2`, `credentialedOrigin`) factored into `src/gating.ts` with offline specs in `scripts/gating-test.ts` (`pnpm test`).
- **Smoothed CO₂ leak (fixed 2026-12-25).** `?smooth=` adds `<metric>_smooth_{n,sum,sumsq}`; the first `stripCo2` removed only `co2_{n,sum,sumsq}`, so anon could read CO₂ via `co2_smooth_*`. Now strips by prefix (`isCo2Col`: `co2` / `co2_*`), so a future CO₂ column fails closed. Repro'd by a new `gating-test` case before the fix.
- **Live smoke: `pnpm gating-smoke <base-url>`** (`scripts/gating-smoke.ts`): anon `/q` (with and without `smooth`) carries exactly the five public metric families + `device_id`/`ts`; anon `/files/list` 401; `/api/auth/oa` redirects to the broker's authorize endpoint as client `awair` with this worker's callback; anon whoami 401; credentialed vs public CORS. Run against local `wrangler dev` 2026-12-25: 5 ok, the two `/q` data checks skipped (empty local store). `wrangler dev --remote` fails at the preview-session exchange (HTTP 400) with this project's token, so the real-data checks run against prod right after deploy.

### Sign-in via the RAC broker (2026-12-25)

Once RAC's broker was live at `auth.rbw.sh` (`~/c/rac/auth`, `specs/open-broker.md` there), the worker dropped its own Google client for it:

- Broker client `awair`, registered with `oa-client.mjs create`, callbacks `https://api.air.rbw.sh/api/auth/oa/callback` and `http://localhost:5151/api/auth/oa/callback` (`wrangler dev` now pins port 5151, next to www's 5150). The secret is `OA_LOGIN_CLIENT_SECRET`, in `.dev.vars` locally.
- `src/auth.ts` builds the adapter with `oaLoginOptions(gate, env, req, { startPath: '/api/auth/oa', callbackPath: '/api/auth/oa/callback', signInPath: '/', home: '/' })`, so every landing (success, `?denied=<email>`, `?error=oa:<why>`, `?sso=<why>`) is on the dashboard after `retargetRedirect`.
- The broker admits any verified Google address; the worker's gate (admin + allowlist) decides access, as before. A refused but verified address lands on `/?denied=<email>`.
- Someone already signed in at the broker (from any rbw.sh site) comes straight back from `/api/auth/oa` without a Google screen; `?prompt=none` makes that a silent attempt.
- The old GCP client "awair-serve (air.rbw.sh)" is unused and can be deleted.

### FE (as built, 2026-12-25)

- `src/lib/api.ts`: `API_ORIGIN` (`https://api.air.rbw.sh`, `VITE_API_ORIGIN` overrides) for `/q`, `/devices`, `/health`, `/files`. A browser sends credentials only once it has signed in here (`localStorage['awair:signed-in']`, set when leaving for the broker, cleared on any refusal or sign-out). Anonymous visitors make exactly the requests they always did: no cookie, no `/whoami`, nothing that needs credentialed CORS. That also means this FE works against a worker without the gate.
- `consumeAuthReturn()` (called in `main.tsx` before the first render) reads and strips the callback's `?denied=` / `?error=` / `?sso=`, and puts back the URL the sign-in left from (the refusal redirect is always `/`).
- `AccessContext`: `/whoami` (TanStack Query), only with the hint. While it's in flight, CO₂ counts as available (no flash of the stand-in for a returning viewer). With the hint and a 401, one silent attempt (`prompt=none`, at most one per 5 min, per tab), so a returning viewer whose session lapsed is signed back in without a click if the broker still knows them.
- `lib/co2.ts` `withoutCo2`: without access, a CO₂ axis shows a stand-in: right becomes humidity (none, when the left already is humidity), left becomes temperature (humidity, when the right already is temperature). The URL keeps CO₂, so a shared link shows it to someone with access. `functions/_lib/og-chart.ts` applies the same rule (OG cards are always anonymous), and now fetches `api.air.rbw.sh`.
- The CO₂ option stays in both metric selects, labelled "🔒 CO₂". Picking it opens the modal, and the select stays on its metric (it's controlled, and the change isn't applied). The CO₂ hotkeys (`c`, `Shift+C`) open the modal too. (A first build disabled the option and put a "🔒 CO₂" pill with a Log in / Request access tooltip beside the select; a disabled option looked absent, and the pill only duplicated the modal.)
- The modal says CO₂ is private and every other metric public, without saying what CO₂ reveals.
- `AccessModal` states: locked ("CO₂ is private", Sign in); denied (the verified address, optional note, Request access → `POST /api/auth/request`, "Use a different account" → `account=choose`); requested; error. The DataTable drops its CO₂ column without access (it would otherwise print 0s from the stripped columns). SpeedDial has Sign in / "Signed in as … (sign out)".
- `test/e2e/co2-gate.spec.ts` (worker mocked, shared `test/e2e/helpers/worker.ts`): anonymous lock, stand-in and table, with no `/api/auth/*` request; Log in's start URL; signed-in CO₂; a refused sign-in's restore + request POST; the silent attempt.

Not done: notifying the owner of a new access request (requests sit in the gate's D1 request store until approved via `/api/auth/requests`; a Pushover ping like `cfw/monitor`'s would close that loop), and an owner-facing approval UI.

## Checklist

**Decisions (Ryan):** ✅ v1 = gate CO₂ metric only, all devices + other metrics public, full res (2026-12-18). Topology = same-site custom domain `api.air.rbw.sh` with the gate in the worker.
**Secrets/infra:** ✅ `api.air.rbw.sh` custom domain on `awair-serve`; ✅ broker client `awair` at `auth.rbw.sh`; `SESSION_SECRET` + `OA_LOGIN_CLIENT_SECRET` in `cfw/serve/.dev.vars` (600). Prod `awair-serve` has no secrets yet: `SESSION_SECRET` (fresh) and `OA_LOGIN_CLIENT_SECRET` go in at deploy.

- [ ] Confirm R2 `awair` bucket has no public `r2.dev`/custom-domain (CF dashboard; the project token can't read R2 bucket settings)
- [x] End anonymous read of `s3://380nwk/awair-*` (2026-12-25, after the S3→R2 producer/cascade cutover; see `specs/s3-to-r2-migration.md`). History that was public before can't be recalled.
- [x] Infra: GCP OAuth client + `api.air.rbw.sh` custom domain (tee); `SESSION_SECRET` generated → `.dev.vars`
- [x] Worker: add `@open-athena/auth` (pin `4309b30`); mount `authRoutes` + broker sign-in (`oa-login`); same-site session cookie; auth migrations applied to local and remote `awair-cascade` D1
- [x] Worker: `authLevel()`; strip `co2_*` (incl. `co2_smooth_*`) for anon in `/q`; gate `/files/*` → anon 401; credentialed CORS *(typechecks, bundles, unit-tested, local smoke 5/5 + 2 skipped; real-data `/q` checks pending deploy)*
- [x] FE: API base `api.air.rbw.sh`; `/whoami` (hinted browsers only) + SpeedDial sign-in; locked CO₂ option → modal; CO₂ hotkeys → modal; `<AccessModal>` (locked / denied + request / requested / error); DataTable CO₂ column hidden *(e2e 5/5, vitest 49, tsc + eslint clean)*
- [x] `functions/og.ts`: fetches `api.air.rbw.sh` with no cookie; CO₂ axes use the stand-in (`withoutCo2`)
- [ ] **Consequential (needs go-ahead):** `wrangler secret put SESSION_SECRET OA_LOGIN_CLIENT_SECRET`; deploy worker; `pnpm gating-smoke https://api.air.rbw.sh`; push `main` (www-ci deploys the FE)
- [ ] Verify matrix above; deploy worker + FE together
