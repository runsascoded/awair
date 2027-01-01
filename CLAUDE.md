# Agent guidance

Read by Claude Code (`CLAUDE.md`) and Codex (`AGENTS.md`, a symlink to this file).

## Project Overview

The `awair` project is a Python CLI tool and automated data collection system for Awair air quality sensors. It consists of:

1. **AWS Lambda functions** (one per device) that fetch data from the Awair API every minute and append to device-specific monthly Parquet originals in Cloudflare R2, then write the affected daily `raw` pyramid tiles
2. **Cloudflare Workers** (`cfw/`): `awair-cascade` (cron) builds the aggregate pyramid tiers in R2 and indexes them in D1; `awair-serve` (`api.air.rbw.sh`) serves queries, devices, health and files; `awair-monitor` (cron) alerts on stale devices
3. **Web dashboard** (React/TypeScript, CF Pages at `air.rbw.sh`) that queries `awair-serve` and visualizes air quality metrics with multi-device support
4. **CLI tool** for manual data fetching, analysis, and multi-device Lambda deployment

## Common Commands

### Python CLI Development

```bash
# Setup environment (uses multi-version venv system)
spd                           # Initialize project with direnv + uv
uv sync                       # Install dependencies
vl                            # List available Python versions
vsw 3.13                      # Switch to Python 3.13

# Code style
ruff check
ruff format

# Testing
pytest
pytest test/test_cli.py       # Run specific test file

# CLI usage
awair --help                  # Main CLI help
awair api raw --help          # Fetch raw data
awair data-info               # Show Parquet file summary
awair hist                    # Histogram of record counts
awair gaps                    # Find timing gaps in data
```

### Lambda Deployment

**Device IDs:**
- **Gym** = 17617
- **BR** = 137496

```bash
# Deploy Lambda for a device (1-minute intervals)
# Originals go to AWAIR_SOURCE_ROOT (default: r2://awair/source); needs R2_* credentials (src/awair/lmbda/README.md)
AWAIR_DEVICE_ID=17617 awair lambda deploy -s awair-updater-17617 -r 1    # Gym
AWAIR_DEVICE_ID=137496 awair lambda deploy -s awair-updater-137496 -r 1  # BR

# Deploy from source (development)
AWAIR_DEVICE_ID=17617 awair lambda deploy -v source -s awair-updater-17617 -r 1

# Other Lambda commands
awair lambda package                  # Build package only
awair lambda synth                    # View CloudFormation template
awair lambda test                     # Test locally

# Monitor logs (specify function)
aws logs tail /aws/lambda/awair-updater-17617 --follow  # Gym
aws logs tail /aws/lambda/awair-updater-137496 --follow  # BR
```

### Web Dashboard Development

```bash
cd www
pnpm install                  # Install dependencies
pnpm run dev                  # Start dev server (http://localhost:5150); don't try to run this yourself, user will have an instance running
pnpm run build                # Build for production
pnpm run lint                 # Lint code
pnpm run test                 # Run tests
```

## Architecture

### Data Flow

```
Awair API
    ↓
Lambda (every 1 min) → R2 `awair` bucket: source/awair-{id}/{YYYY-MM}.parquet (lossless originals, private)
                                          pyramid/awair-{id}/raw/1d/… (daily raw tiles)
                           ↓
awair-cascade (CF cron) → pyramid/… aggregate tiers (m3 … d1), indexed in D1 `awair-cascade`
                           ↓
awair-serve (api.air.rbw.sh) → Web Dashboard (air.rbw.sh, CF Pages)

Multi-Device Example:
  Gym (17617):  EventBridge (1min) → Lambda → r2://awair/source/awair-17617/{YYYY-MM}.parquet
  BR (137496):  EventBridge (1min) → Lambda → r2://awair/source/awair-137496/{YYYY-MM}.parquet
```

The frozen pre-2026-12-25 copies in `s3://380nwk/awair-*/` are kept only for rollback until retired (`specs/s3-to-r2-migration.md`).

### Monthly Sharding

Data is stored in monthly shards to reduce Lambda write amplification:
- Each Lambda invocation only downloads/uploads the current month's file (~14-44k rows)
- Historical months are immutable (never modified after month ends)
- Frontend fetches from multiple monthly files in parallel for longer time ranges
- CLI commands auto-detect and aggregate across monthly files

### Key Components

#### 1. Lambda Data Updater (`src/awair/lmbda/`)

The Lambda function runs on a schedule (EventBridge) and conditionally updates the device's monthly R2 original:

- **`updater.py`**: Lambda handler (`lambda_handler()` entry point)
  - ETag-conditional writes, with a repair intent written first and acknowledged after the pyramid tiles land (details in `src/awair/lmbda/README.md`)
  - Fetches incremental data since latest timestamp in Parquet file
  - Deduplicates and merges with existing data using `ParquetStorage`

- **`app.py`**: CDK infrastructure definition
  - Creates the Lambda function; S3 data IAM permissions only for an S3 source (an R2 source uses the `R2_*` credentials)
  - Sets up EventBridge schedule (default: 1 minute, configurable via `-r` flag)
  - Uses AWS Lambda Pandas layer for pandas/pyarrow dependencies
  - Reserved concurrency of 1 (prevents race conditions)
  - Stack name configurable via `--stack-name` / `-s` flag

- **`deploy.py`**: Deployment orchestration
  - `create_lambda_package()`: Builds deployment ZIP from PyPI or source
    - PyPI mode: installs specific version from PyPI (immutable, versioned)
    - Source mode: bundles local code (for development/testing)
  - `bake_device_config()`: Embeds device configuration into package
  - `deploy_with_cdk()`: Runs CDK deployment with environment variables
  - Resolves actual installed version from package metadata

#### 2. Storage Layer (`src/awair/storage.py`)

`ParquetStorage` class provides context-managed access to Parquet files (local, R2 or S3):

- **Context manager pattern**: Loads on `__enter__`, saves on `__exit__` if dirty
- **Object stores**: Works with `r2://bucket/key` and `s3://bucket/key` paths
- **Deduplication**: `insert_air_data()` merges new records, handles conflicts
- **Conflict handling**: Three modes: `warn` (default), `error`, `replace`
- **Timezone handling**: Normalizes all timestamps to naive UTC

Fields: `timestamp`, `temp`, `co2`, `pm10`, `pm25`, `humid`, `voc`

#### 3. API Client (`src/awair/cli/api.py`)

- **`fetch_raw_data()`**: Fetches data from Awair API with rate limiting
  - Returns dict with success status, data, and metadata
  - Handles 429 rate limit errors gracefully
  - Calculates actual time range and average interval

- **`fetch_date_range()`**: Fetches data across large time ranges
  - Adaptive chunking based on API responses
  - Backward iteration (newest to oldest)
  - Integrates with `ParquetStorage` for incremental updates

#### 4. Configuration (`src/awair/cli/config.py`)

**Source root** (lossless originals):
- `AWAIR_SOURCE_ROOT` environment variable (legacy fallback: `AWAIR_S3_ROOT`)
- Default: `r2://awair/source`

All original files follow a fixed structure under the source root:
```
{SOURCE_ROOT}/
├── devices.parquet             # Device registry (cached from API)
├── awair-17617/                # Device data (monthly shards)
│   ├── 2025-06.parquet
│   ├── 2025-07.parquet
│   └── ...
├── awair-137496/
│   └── ...
└── ...
```

The derived pyramid (`pyramid/awair-{id}/{tier}/…` in the same R2 bucket, layout in `src/awair/pyramid.yml`) is configured separately and is what the dashboard reads, via `awair-serve`.

**API Token** (required):
1. `AWAIR_TOKEN` environment variable
2. `.token` file (local)
3. `~/.awair/token` file

**Device** (auto-discovers if not set):
1. `AWAIR_DEVICE_TYPE` + `AWAIR_DEVICE_ID` env vars
2. `.awair-device` file (format: `awair-element,12345`)
3. `.awair/device` (Lambda package baked-in config)
4. `~/.awair/device` file
5. Auto-discovery (saves to `~/.awair/device`)

**Device selection** (for CLI commands):
```bash
# Switch devices using -i flag (numeric ID or name pattern)
awair data info -i 17617                 # Numeric device ID
awair data info -i "gym"                 # Name pattern (case-insensitive regex)
awair data gaps -i br -n 10 -m 5         # Works with all data commands
```

Device name resolution:
- Numeric strings or integers → exact device ID match
- Non-numeric strings → regex pattern match against device names (case-insensitive)
- Must match exactly one device (ambiguous patterns raise an error)
- Device list cached in `{SOURCE_ROOT}/devices.parquet` (1 hour TTL)
- Use `awair api devices --refresh` to force refresh cache

#### 5. Web Dashboard (`www/`)

React + TypeScript + Vite application:

- **`src/services/awairService.ts`** / **`dataSources/pyrmtsSource.ts`**: query `awair-serve` (`api.air.rbw.sh`)
  - `/q` returns pre-aggregated pyramid rows for a range and bin budget (CO₂ only for a signed-in session with access)
  - `/devices` lists devices; `/health` and `/files/*` back the health page and file browser

- **Components**:
  - `AwairChart.tsx`: Main chart (pltly's SVG backend) with dual Y-axis support
  - `ChartControls.tsx`: Time range and metric selection
  - `AggregationControl.tsx`: X-axis grouping/aggregation settings
  - `YAxesControl.tsx`: Y-axis metric selection dropdowns
  - `DevicesControl.tsx`: Multi-device selection
  - `RangeWidthControl.tsx`: Time range duration buttons
  - `DataTable.tsx`: Paginated data table
  - `ThemeToggle.tsx`: Dark/light mode switcher
  - `DevicePoller.tsx`: Headless component for per-device smart polling

- **Hooks**:
  - `useDevices.ts`: Fetches device list from `awair-serve` `/devices`
  - `useSmartPolling.ts`: Burst retry + exponential backoff polling synced to Lambda updates
  - `useMultiDeviceAggregation.ts`: Aggregation across multiple devices
  - `useDataAggregation.ts`: Adaptive aggregation based on zoom level and container width
  - `useTimeRangeParam.ts`: URL-persisted time range state
  - `useMetrics.ts`: URL-persisted Y-axis metric selection
  - `useLatestMode.ts`: Auto-update when new data arrives

- **Keyboard shortcuts**: Powered by [use-kbd] library (not a local hook)
  - Configured in `www/src/config/hotkeyConfig.ts`
  - Press `?` to open shortcuts modal, `⌘K` / `Ctrl+K` for command palette

[use-kbd]: https://github.com/runsascoded/use-kbd

### Lambda Deployment Process

1. **Package Creation** (`deploy.py:create_lambda_package()`):
   - Install dependencies to temp directory
   - Copy source files (PyPI or local) excluding `lmbda/` directory
   - Bake device config into `.awair/device` file in package
   - Create ZIP file (`lambda-updater-deployment.zip` or `lambda-updater-pypi-deployment.zip`)
   - Extract version from package metadata (PyPI) or `pyproject.toml` (source)

2. **CDK Deployment** (`deploy.py:deploy_with_cdk()`):
   - Set environment variables: `AWAIR_TOKEN`, `AWAIR_DATA_PATH`, `AWAIR_VERSION`, etc.
   - Run `cdk deploy` with `app.py` as the CDK app
   - CDK creates: Lambda function, IAM role, EventBridge rule, CloudWatch logs

3. **IAM Permissions** (`app.py:AwairLambdaStack`):
   - For an S3 source only: GetObject/PutObject/DeleteObject on `arn:aws:s3:::{bucket}/{key}`, List on the bucket
   - An R2 source (the default) gets no S3 data permissions; it uses `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_ENDPOINT_URL`

### Rate Limiting and Scheduling

- **Awair API limit**: Unknown; requested 5-6k/day from Awair support (2025-11-21), awaiting confirmation
  - Rate limit error: `{"code":8, "message":"Too many requests during the past 24 hours"}`
  - Test: `curl -H 'Authorization: Bearer $AWAIR_TOKEN' 'https://developer-apis.awair.is/v1/users/self/devices/awair-element/17617/air-data/raw?limit=1'`
- **Lambda schedule**: Every 1 minute (configurable via `-r` flag)
- **Daily requests per device**: 1,440/day (1 min intervals)
- **Multi-device**: 1,440 × N devices per day (e.g., 2,880/day for 2 devices)
- **Reserved concurrency**: 1 per function (no concurrent executions, prevents race conditions)
- **Backfill on rate limit recovery**: Lambda fetches with `limit=360`, API returns up to 60 min/request; gaps catch up at ~1 hour per Lambda invocation

### Conditional Source Updates

Each invocation writes a repair intent (`YYYY-MM.parquet.pending.json`) before an ETag-conditional write of the monthly original, then writes and invalidates the affected daily pyramid tiles, and acknowledges the intent only after that succeeds. A later invocation replays pending intents, so a failed tile write can't strand data. Details: `src/awair/lmbda/README.md`.

## Development Workflow

### Making Changes to Lambda

1. Test locally: `awair lambda test`
2. Deploy from source: `awair lambda deploy -v source`
3. Monitor logs: `awair lambda logs --follow`
4. Once stable, bump version in `pyproject.toml` and publish to PyPI
5. Deploy production: `awair lambda deploy -v X.Y.Z`

### Publishing to PyPI

```bash
# Update version in pyproject.toml
# Build and publish (commands not shown, use standard Python packaging tools)
# Deploy to production Lambda
awair lambda deploy -v X.Y.Z
```

### Date/Time Format

The CLI uses a compact datetime parser (`src/awair/dt.py`):
- `250710` → July 10, 2025
- `250710T16` → July 10, 2025 at 4 PM UTC
- `20250710T1630` → July 10, 2025 at 4:30 PM UTC

Functions accept both naive datetimes (interpreted as UTC) and timezone-aware datetimes.

## Important Notes

### Lambda Package Exclusions

The `lmbda/` directory is excluded from Lambda deployment packages to avoid:
- Recursive directory issues
- Unnecessary CDK dependencies in Lambda runtime
- Import errors when Lambda code tries to import deployment-only modules

The CLI handles this gracefully via conditional imports in `src/awair/cli/lmbda.py`.

### Source Path Handling

Both CLI and Lambda respect the same configuration hierarchy for source paths (`AWAIR_SOURCE_ROOT`, then the legacy `AWAIR_S3_ROOT`, then `r2://awair/source`).

### Web Dashboard Deployment

`.github/workflows/www-ci.yml` builds, lints and runs the E2E suite on pushes touching `www/`, then (on `main`) deploys `www/dist` plus the Pages Functions in `www/functions/` to the `awair-www` CF Pages project (`air.rbw.sh`). The Functions rewrite each page's `og:image` to `/og?<query>`, which renders that view's share card from live worker data.

### Data Fetching Architecture

The frontend's `DataSource` interface (`www/src/services/dataSource.ts`) has one implementation, `PyrmtsSource` (`pyrmts-cfw`): each fetch asks `awair-serve` `/q` for a device's rows over a range with a bin budget, and the worker picks the pyramid tier (m3 … d1, or raw) that fits. `plan.authoritativeEnd` (the latest reading) drives smart polling.

### ROADMAP Conventions

`www/ROADMAP.md` tracks planned work. Remove completed items (don't leave them checked off); history is in git.
