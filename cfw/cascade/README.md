# `cfw/cascade`

Cloudflare Worker that maintains awair's pyrmts tier shards via
`pyrmts` gap discovery + `converge()`. Runs every minute; each tick
diffs pyramid.yml's expected shards against what D1 says has been
written, and writes whatever's missing until it hits a 25 s wall-clock
budget.

Companion to:

- `cfw/serve/` — reads shards, serves `GET /q`.
- `cfw/monitor/` — HEADs raw shards, sends Pushover alerts on freshness gaps.
- Lambda ×4 devices — owns the current raw daily tip. Cascade reconciles closed original months into daily raw tiles, including valid empty days, then consolidates monthly raw and builds coarser tiers.

Spec: `specs/cfw-cascade.md`.

## Endpoints

- `GET /health` — returns `{ok: true, worker: 'awair-cascade'}` (Phase 2
  will replace with a full HealthSnapshot).
- `GET /converge?devices=&tiers=&dryRun=1` — manual trigger. Secret-gated
  via `?key=` (from `wrangler secret put MANUAL_KEY`).

## Closed source reconciliation

Missing or invalidated monthly raw shards are reconciled from `RAW_SOURCE_ROOT` (prepared config: `r2://awair/source`). Private originals are read through the native R2 binding; the HTTP source path remains available during the transition. The config must be deployed according to [the source migration procedure][source-migration]. A valid closed month establishes which daily tiles are empty; failed or absent source responses never establish completeness. The source snapshot under `raw/_sources/YYYY-MM.json` records the ETag and confirmed measurement gaps, which `/health` exposes separately from processing coverage.

Every downstream write requires complete, current expected inputs. Old partial R2 bodies cannot substitute for missing or invalidated registered shards. Reconciliation invalidates overlapping rollups before and after daily writes, so the normal cron rebuilds all affected tiers. Repairs can span multiple budgeted ticks; source evidence is published only after all daily writes succeed. Reconciled sources are subsequently checked with conditional GETs for historical source repairs. See [the sparse consolidation specification][sparse-consolidation].

## Deploy (one-time setup)

Prereq: `wrangler login` with a CF Paid account (needed for 1000
subrequests/invocation, which cascade catch-up can hit).

```bash
cd cfw/cascade
pnpm install

# 1. Create D1 database.
pnpm wrangler d1 create awair-cascade
# → copy the printed database_id into wrangler.toml (both prod + [env.dev])

# 2. Apply migrations (creates pyramid_watermarks + pyramid_shards).
pnpm run d1:apply:remote

# 3. Set MANUAL_KEY secret (gates /converge to prevent unauthenticated writes).
pnpm wrangler secret put MANUAL_KEY

# 4. Deploy.
pnpm run deploy
```

## Bootstrap (fill upper tiers for the first time)

The R2 pyramid currently has ~40 days of missing upper-tier shards
(m5/m30/h3/d1/d7/mo1 for 2026-06 and 2026-07). Cascade could self-heal
from scratch, but doing the initial catch-up via the Python CLI on `e`
is faster: no per-tick 25 s budget, ~15-30 min wall-clock total.

On `e` (or wherever `awair` CLI + AWS/R2 creds live):

```bash
# Rebuild every device × tier × period from scratch. --force overwrites
# existing shards (so if a stale current-month shard is present, it gets
# rebuilt from fresh raw).
awair pyramid backfill -F -o r2://awair

# ~15-30 min wall-clock. Progress prints per shard.
```

Then seed D1 with what the backfill wrote. Two options:

- **A. Direct SQL from R2 inventory.** Ask R2 for the list of keys, emit
  one `INSERT` per key. Simple; can copy-paste into
  `wrangler d1 execute`.

- **B. Let cascade discover.** Deploy cascade with an empty D1
  `pyramid_shards` table and let the first `convergeAll` tick discover
  every shard as "missing" — the write path is idempotent (re-writes
  are byte-equivalent) but wasteful (rewrites everything). Not
  recommended for the initial bootstrap.

Sticking with A. Post-backfill, on `e`:

```bash
# Emits INSERT statements to stdout, one per R2 key.
awair pyramid seed-index --pyramid-name awair --out /tmp/seed-index.sql
```

(This CLI is a follow-up task — until it lands, seed via a small
one-shot script that walks R2 and writes `INSERT`s.)

Then, locally with wrangler auth:

```bash
pnpm wrangler d1 execute awair-cascade --remote --file /tmp/seed-index.sql
```

Cascade's next tick will see nothing missing and be a quiet no-op.

## Smoke test

```bash
# 1. Test the /health endpoint.
curl 'https://awair-cascade.<subdomain>.workers.dev/health'
# → {"ok":true,"worker":"awair-cascade"}

# 2. Dry-run a converge — should show 0 missing after bootstrap.
curl 'https://awair-cascade.<subdomain>.workers.dev/converge?dryRun=1&key=<MANUAL_KEY>' | jq

# 3. Verify FE at ?x=4px on air.rbw.sh no longer hits the empty-state
#    panel (added in `d9400fe`). The chart should render at m5 tier now.
open 'https://air.rbw.sh/?x=4px&d=+desk+br+rt&y=tcaA&s=2h&t=-1d'
```

## Adding / renaming / deactivating a device

Devices live in the D1 `devices` table (Phase 1b). Refresh flow:

```bash
# 1. Refresh the selected source store's cache from Awair's API.
awair api devices --refresh

# 2. Regenerate + apply the D1 seed. Idempotent UPSERTs; safe to re-run.
awair pyramid seed-devices | pnpm -C cfw/cascade wrangler d1 execute awair-cascade --remote --file -
```

Cascade picks up the new device on the next cron tick; FE picks it up on the next `useDevices` refetch (1 h stale-time, force with a page reload).

## Dev environment

`wrangler.toml` declares `[env.dev]` for iteration without touching prod
cron. It shares the same R2 bucket + D1 database but writes rows to
D1 under `pyramid = 'awair-dev'` so prod's watermark grid is unaffected.

```bash
# Local iterate. Test the cron with --test-scheduled or hit /converge:
pnpm wrangler dev --env dev --remote
curl 'http://localhost:8787/converge?dryRun=1'
```

## Tail logs

```bash
pnpm run tail
```

## Health monitor + Pushover alerts

Each cron tick also runs a health monitor (`src/monitor.ts`, pure logic in
`src/health.ts`) that pages Pushover on healthy↔unhealthy *transitions*,
deduped through the `health_state` D1 table (migration `0006`). A sustained
outage pages once (down) and once (recovered), not every minute.

Checks (per device unless noted):

- **`raw-tip`** — Lambda liveness: the current-day raw tip must be younger
  than `HEALTH_RAW_TIP_MAX_AGE_MS` (default 5 min).
- **`cascade-lag`** — cascade liveness: the finest aggregate tier's (`m10`)
  newest shard must be younger than `HEALTH_CASCADE_MAX_LAG_MS` (default 2 d;
  `m10`'s 1 d rung closes daily, so normal lag is <~1.5 d).
- **`serve-empty`** — a coarse-budget 7 d probe against `SERVE_URL`; fails on
  an empty plan (`tier=None`), gated by `HEALTH_SERVE_EMPTY_MIN_CONSECUTIVE`
  (default 3 ticks ≈ 3 min) so the benign sub-minute D1-read transient does
  not page. Skipped when `SERVE_URL` is unset.

Stored *coarse*-shard age (e.g. `d1` ~23 d, `h2/h6` ~7 d) is the
immutable-closed-shard ladder cadence, **not** a fault — the serve bridges
every open tail from the raw tip — so it is deliberately not alerted on.

Setup (one-time): create a Pushover application, then set the two secrets.
Until both are set the monitor still evaluates + persists state but sends
nothing (a no-op), so it is safe to deploy first.

```bash
pnpm wrangler secret put PUSHOVER_TOKEN   # Pushover application (API) token
pnpm wrangler secret put PUSHOVER_USER    # Pushover user (or group) key
```

`SERVE_URL` is a plain var in `wrangler.toml`. Thresholds
(`HEALTH_*`) are optional vars; the defaults above apply when unset.

### Telemetry: tracking the empty-plan transient

The serve worker's failure mode is a silent HTTP 200 with an empty plan
(`tier=None`) — a transient incomplete D1 `listShards` read — so it never
surfaces as a logged error, and Workers Logs (3-day retention) only show a
200. `serve_events` (migration `0007`) is the durable, SQL-queryable record
of how often it actually happens. It logs *anomalies only*:

- `probe_empty` — the `serve-empty` health probe hit `tier=None` (synthetic
  ~1/min baseline, independent of user traffic).
- `client_empty` — a real FE fetch hit the transient; `attempts` +
  `recovered` record how the in-fetch retry fared (`pyrmtsSource.ts` beacons
  via `navigator.sendBeacon` → `POST /event`).
- `client_error` — a real FE fetch got a non-2xx / threw (`status`, `detail`)
  — catches the genuine D1/R2 throws that otherwise vanish as unlogged 400s.

```bash
# Rolling summary (byKind + byDay counts, recent rows):
curl 'https://awair-cascade.ryan-0dc.workers.dev/events?days=7' | jq

# Or straight SQL:
pnpm wrangler d1 execute awair-cascade --remote \
  --command "SELECT date(ts/1000,'unixepoch') d, kind, count(*) FROM serve_events GROUP BY d, kind ORDER BY d DESC"
```

`POST /event` is CORS-open + `sendBeacon`-friendly (text/plain, no preflight)
and validates/clamps every field (`src/events.ts`). Rows are anomalies only,
so the table stays small.

[sparse-consolidation]: ../../specs/done/sparse-consolidation.md
[source-migration]: ../../specs/s3-to-r2-migration.md
