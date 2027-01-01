# [Awair] Air Quality Dashboard

[![PyPI version](https://badge.fury.io/py/awair.svg)](https://badge.fury.io/py/awair)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Dashboard](https://img.shields.io/badge/Dashboard-air.rbw.sh-blue)][air.rbw.sh]

A Python CLI tool and automated data collection system for [Awair] air quality sensors. Provides real-time data fetching using [the Awair API][API], historical analysis, automated storage in Cloudflare R2 via AWS Lambda (per-device), a Cloudflare Worker API, and a web dashboard for visualization.

<a href="https://air.rbw.sh" target="_blank">
  <img src="https://air.rbw.sh/og" alt="Awair Dashboard" />
</a>

## Features

- **Web Dashboard**: Real-time visualization at [air.rbw.sh]
- **CLI Interface**: Raw data fetching, analysis, and export from Awair sensors
- **Automated Collection**: AWS Lambda functions that collect data every minute per device
- **Multi-Device Support**: Separate Lambda stacks and Parquet files per device
- **R2 Storage**: Lossless monthly Parquet originals, plus a pre-aggregated pyramid the dashboard's worker API serves
- **Data Analysis**: Built-in tools for gaps analysis, histograms, and data summaries
- **Flexible Storage**: Works with local files, R2, or S3 (configurable default paths)
- **AWS Deployment**: One-command CDK deployment with automatic IAM permissions

## Installation

### From PyPI (Recommended)

```bash
# Basic installation
pip install awair

# With Lambda deployment support
pip install awair[lambda]

# Development installation
pip install awair[dev]
```

### From Source

```bash
git clone https://github.com/runsascoded/awair.git
cd awair
pip install -e .
```

## Configuration

### API Token
Set your Awair API token via:
- Environment variable: `export AWAIR_TOKEN="your-token"`
- Local file: `echo "your-token" > .token`
- User config: `echo "your-token" > ~/.awair/token`

**API Rate Limits:**
- **Hobbyist tier** (default): Advertised 500/day, observed up to 1,280/day
- **Enterprise tier**: 86,400/day (60 requests/minute)
- Contact `developer@getawair.com` to request a rate limit increase
- Thanks to Steve at Awair for upgrading this project to Enterprise tier!

### Device Configuration
Configure your Awair device via:
- Environment variables: `export AWAIR_DEVICE_TYPE="awair-element" AWAIR_DEVICE_ID="12345"`
- Local file: `echo "awair-element,12345" > .awair-device`
- User config: `echo "awair-element,12345" > ~/.awair/device`
- **Auto-discovery**: If not configured, the CLI will automatically detect your device on first use
- **Command-line flag**: Use `-i/--device-id` with numeric ID or name pattern (regex):
  - `awair data info -i 17617` (numeric ID)
  - `awair data info -i "Ryan"` (name pattern)
  - `awair data info -i "^Awair 2$"` (exact regex match)

### Data Storage Location
Select the original-data store with `AWAIR_SOURCE_ROOT` (for example, `r2://awair/source` for private R2). `AWAIR_S3_ROOT` remains a legacy fallback; the default is `r2://awair/source`, authoritative since the 2026-12-25 cutover (the frozen `s3://380nwk` copies are kept only for rollback until retired). Monthly originals live at `awair-{device_id}/YYYY-MM.parquet`, and the device cache is `devices.parquet`. Explicit CLI `-d` paths also support local files, S3, and R2. The derived R2 pyramid has its own configuration and is not a lossless original-data archive.

The [source migration specification] records the historical copies, verification, and the 2026-12-25 live cutover. Deployment/recovery details are in [the Lambda README].

## Usage

### Data Collection

```bash
# Fetch raw API data and save to configured data file
awair api raw --from-dt 250710T10 --to-dt 250710T11

# Fetch raw API data and output as JSONL to stdout
awair api raw --from-dt 250710T10 --to-dt 250710T11 -d /dev/null

# Fetch only new data since latest timestamp in storage
awair api raw --recent-only

# Check your account info
awair api self

# List your devices (cached, 1 hour TTL)
awair api devices

# Force refresh device list from API
awair api devices --refresh
```

### Data Analysis

```bash
# Show data file summary
awair data info
awair data info -d s3://your-bucket/data.parquet

# Daily histogram of record counts
awair data hist
awair data hist --from-dt 250710 --to-dt 250712

# Find timing gaps in data
awair data gaps -n 5 -m 300  # Top 5 gaps over 5 minutes
```

### AWS Lambda Deployment

```bash
# Deploy automated data collector for a device (1-minute intervals)
awair lambda deploy -s awair-updater-17617 -r 1

# Deploy for multiple devices (separate stacks; originals go to `AWAIR_SOURCE_ROOT`, default `r2://awair/source`)
AWAIR_DEVICE_ID=17617 awair lambda deploy -s awair-updater-17617 -r 1
AWAIR_DEVICE_ID=137496 awair lambda deploy -s awair-updater-137496 -r 1

# View CloudFormation template
awair lambda synth

# Monitor logs (specify function name)
aws logs tail /aws/lambda/awair-updater-17617 --follow

# Test locally
awair lambda test
```

## Data Format

Sensor data is stored in Parquet format with these fields:

| Field | Type | Description |
|-------|------|-------------|
| `timestamp` | datetime | UTC timestamp |
| `temp` | float | Temperature (°F) |
| `co2` | int | CO2 (ppm) |
| `pm10` | int | PM10 particles |
| `pm25` | int | PM2.5 particles |
| `humid` | float | Humidity (%) |
| `voc` | int | Volatile Organic Compounds |

### Example Data

```json
{"timestamp":"2025-07-05T22:22:06.331Z","temp":73.36,"co2":563,"pm10":3,"pm25":2,"humid":52.31,"voc":96}
{"timestamp":"2025-07-05T22:21:06.063Z","temp":73.33,"co2":562,"pm10":3,"pm25":2,"humid":52.23,"voc":92}
```

## Architecture

### Automated Data Collection

The system uses AWS Lambda for automated data collection:

- **Schedule**: Runs every minute via EventBridge (configurable)
- **Multi-Device**: Separate Lambda stack per device
- **Storage**: Updates the device's monthly R2 original incrementally, then its daily `raw` pyramid tiles
- **Efficiency**: Only fetches data since last update
- **Reliability**: ETag-conditional writes and replayable repair intents (see [the Lambda README])
- **Scalability**: Each device has its own schedule and source path

### CLI Integration

The CLI works the same with local files, R2, and S3:

```python
# Both work the same way
storage = ParquetStorage('local-file.parquet')
storage = ParquetStorage('r2://bucket/file.parquet')
```

### Configurable Deployments

Lambda deployments respect user configuration:

- S3 data permissions are generated per bucket for an S3 source; an R2 source needs none
- Environment variables passed to Lambda runtime
- Support for any R2 or S3 bucket/key combination

## Development

### Setup

```bash
pip install -e ".[dev]"
```

### Code Style

```bash
ruff check
ruff format
```

### Testing

```bash
pytest
```

## Lambda Deployment

Deploy AWS Lambda function for automated data collection:

```bash
# Deploy latest PyPI version for a device (recommended)
AWAIR_DEVICE_ID=17617 awair lambda deploy -s awair-updater-17617 -r 1

# Deploy specific PyPI version
awair lambda deploy -v 0.0.1 -s awair-updater-17617 -r 1

# Deploy from local source (development)
awair lambda deploy -v source -s awair-updater-17617 -r 1

# Build package only (no deploy)
awair lambda deploy --dry-run
```

**Multi-Device Deployment:**
Each device gets its own Lambda stack with independent:
- EventBridge schedule (default: 1 minute)
- R2 monthly originals (`awair-{device_id}/YYYY-MM.parquet`)
- CloudWatch logs
- IAM permissions

**PyPI Deployment (Default):**
- ✅ **Exact Versions**: Deploy specific, tested releases
- ✅ **Immutable**: Consistent across environments
- ✅ **Traceable**: Clear version tracking in Lambda
- ✅ **Production Ready**: Uses published releases

**Source Deployment (`-v source`):**
- 🔧 **Development**: Test local changes before publishing
- 🚀 **Latest Features**: Access unreleased functionality

## AWS Infrastructure

Each Lambda deployment creates:

- **Lambda Function**: `awair-updater-{device_id}` (e.g., `awair-updater-17617`)
- **EventBridge Rule**: Configurable schedule (default: 1 minute)
- **IAM Role**: execution only; R2 access uses the `R2_*` credentials (see [the Lambda README])
- **CloudWatch Logs**: 2-week retention
- **Environment Variables**: `AWAIR_TOKEN`, `AWAIR_DATA_PATH`, `AWAIR_DEVICE_ID`, `R2_*`

**Example: Two devices**
```
Stack: awair-updater-17617
  ├─ Lambda: awair-updater-17617
  ├─ EventBridge: rate(1 minute)
  └─ R2: r2://awair/source/awair-17617/

Stack: awair-updater-137496
  ├─ Lambda: awair-updater-137496
  ├─ EventBridge: rate(1 minute)
  └─ R2: r2://awair/source/awair-137496/
```

### Required AWS Permissions

For deployment, you need permissions to create:
- Lambda functions and layers
- IAM roles and policies
- EventBridge rules
- CloudWatch log groups

## OG Image Generation

Share previews are rendered on the fly by a Cloudflare Pages Function: `/og?<query>` (`www/functions/og.ts`) draws a 1200×630 card of the view that query selects (metrics, devices, time range, smoothing) from live worker data, and `www/functions/_middleware.ts` points each page's `og:image` / `twitter:image` at it. The card is public, so CO₂ shows its stand-in, as it does for a signed-out viewer. Images are edge-cached for 5 minutes.

The `?og` URL parameter still renders a screenshot-optimized dashboard view (larger fonts, no controls), which sets `window.chartReady` once drawn.

## Date/Time Format

The CLI uses a compact date format for convenience:

- `250710` → July 10, 2025
- `250710T16` → July 10, 2025 at 4 PM
- `20250710T1630` → July 10, 2025 at 4:30 PM

## License

MIT License - see LICENSE file for details.

[Awair]: https://www.getawair.com/
[API]: https://docs.developer.getawair.com/
[air.rbw.sh]: https://air.rbw.sh
[source migration specification]: specs/s3-to-r2-migration.md
[the Lambda README]: src/awair/lmbda/README.md
