import json
import os
import re
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pandas as pd

from awair.cli.api import fetch_date_range
from awair.source import edit_object, object_location, put_object, read_object, read_parquet
from awair.storage import ParquetStorage

# Default row group size for monthly files (matches shard command)
# 5000 rows = ~3.5 days at 1-minute intervals = ~80KB per RG
DEFAULT_ROW_GROUP_SIZE = 5000


def get_data_base_path():
    """Get the S3 or private R2 device source directory."""
    data_path = os.getenv('AWAIR_DATA_PATH')
    if not data_path:
        raise ValueError('AWAIR_DATA_PATH environment variable not set')

    object_location(data_path)

    # Remove .parquet suffix if present (backward compatibility)
    if data_path.endswith('.parquet'):
        data_path = data_path[:-8]

    return data_path


def get_monthly_source_path(dt: datetime | None = None) -> str:
    """Get the source URI for the UTC month containing the datetime."""
    if dt is None:
        dt = datetime.now(timezone.utc)

    base_path = get_data_base_path()
    year_month = dt.strftime('%Y-%m')
    monthly_path = f'{base_path}/{year_month}.parquet'

    return monthly_path


def device_id_from_data_path(base_path: str) -> int:
    """Extract numeric device ID from an `awair-{id}` path component.

    Examples:
        's3://380nwk/awair-17617' → 17617
        's3://bucket/awair-137496.parquet' → 137496
    """
    m = re.search(r'awair-(\d+)', base_path)
    if not m:
        raise ValueError(f'cannot extract device_id from {base_path!r}')
    return int(m.group(1))


def write_pyrmts_raw_shard(
    df: pd.DataFrame,
    device_id: int,
    now: datetime,
    inserted_range: tuple[datetime, datetime],
    *,
    day: datetime | None = None,
) -> None:
    """Write the pyrmts `raw` tier TIP shard (finest rung — `1d` per current
    pyramid config) for the current UTC day from the just-merged df, then
    append a shard-invalidation journal entry covering `inserted_range` so
    cascade re-derives only the downstream tiers that overlap the newly-fetched
    minutes.

    Streaming-tip pattern (per pyrmts `specs/done/streaming-tip-writer.md`):
    Lambda owns the finest rung as a growing tip; cascade consolidates finer
    rungs → coarser rungs (`raw/1mo/YYYY-MM.parquet`) at month-close via
    `pyrmts.tileFromExisting`.

    Called after the original commits. Failures propagate so the durable
    source-side intent remains available to the next invocation.
    """
    from awair.pyramid.builder import aggregate_raw, format_key, repo_pyramid_config, row_group_size_for_bin
    from awair.pyramid.invalidate import invalidate_interval
    from awair.pyramid.io import write_parquet

    config = repo_pyramid_config()
    raw_tier = config.tier('raw')

    # Tip rung: the FINEST shard duration (`shards[0]`). Lambda always writes
    # to the tip; cascade owns any coarser rungs via same-tier consolidation.
    # NB: filter on `timestamp` (datetime64 naive UTC — merged_df's storage
    # schema, see `awair.storage.FIELDS`), NOT `ts`. `aggregate_raw` converts
    # `timestamp` → `ts` (INT64 ms) as part of its output — this filter must
    # run BEFORE aggregation.
    tip_rung = raw_tier.shards[0]
    period_dt = day or now
    if tip_rung == '1d':
        period = period_dt.strftime('%Y-%m-%d')
        day_start = period_dt.replace(hour=0, minute=0, second=0, microsecond=0, tzinfo=None)
        day_end = day_start + timedelta(days=1)
        ts_naive = pd.to_datetime(df['timestamp'], utc=True).dt.tz_localize(None)
        day_df = df[(ts_naive >= day_start) & (ts_naive < day_end)]
    elif tip_rung == '1mo':
        # Legacy single-rung path (pre-multi-rung-raw).
        period = period_dt.strftime('%Y-%m')
        day_df = df
    else:
        raise ValueError(f"unsupported raw tip rung {tip_rung!r} (expected '1d' or '1mo')")

    shard = aggregate_raw(day_df, device_id=device_id, tier=raw_tier, metrics=config.metrics)
    key = format_key(config.key_template, device_id=device_id, tier='raw', shard=tip_rung, period=period)
    bucket = config.storage.get('bucket')
    if not bucket:
        raise ValueError("pyramid storage config missing 'bucket'")
    url = f'r2://{bucket}/{key}'
    write_parquet(shard, url, row_group_size=row_group_size_for_bin(raw_tier.bin))
    print(f'Wrote pyrmts raw shard: {url} ({len(shard)} rows)')

    # Narrow the invalidation to the actual fetch window rather than the
    # shard's whole-period ts range — cascade only rebuilds downstream
    # shards whose period overlaps `inserted_range`, so O(N-rungs)
    # rewrites per Lambda tick instead of "every August shard every tick".
    start, end = inserted_range
    n = invalidate_interval(config, start, end, now=now)
    print(f'Invalidated [{start.isoformat()}, {end.isoformat()}) — {n} journal entries')


def record_pending(
    source_path: str,
    start: datetime,
    end: datetime,
) -> None:
    """Persist repair intent before committing an original; extend with CAS."""
    path = source_path + '.pending.json'
    try:
        data, etag = read_object(path)
    except FileNotFoundError:
        etag = None
    else:
        pending = json.loads(data)
        if pending['version'] != 1:
            raise ValueError(f'Unsupported repair intent at {path}')
        if not pending.get('complete', False):
            start = min(start, pd.Timestamp(pending['start']))
            end = max(end, pd.Timestamp(pending['end']))
    payload = {'version': 1, 'id': str(uuid4()), 'start': start.isoformat(), 'end': end.isoformat()}
    put_object(path, (json.dumps(payload) + '\n').encode(), etag=etag)


def repair_pending(
    source_path: str,
    device_id: int,
    now: datetime,
) -> bool:
    """Replay affected daily shards from the authoritative source snapshot.

    Intent is acknowledged only after all writes and invalidations succeed.
    A newer concurrent intent prevents acknowledgement and remains repairable.
    """
    path = source_path + '.pending.json'
    try:
        data, etag = read_object(path)
    except FileNotFoundError:
        return False
    pending = json.loads(data)
    if pending['version'] != 1:
        raise ValueError(f'Unsupported repair intent at {path}')
    if pending.get('complete', False):
        return False
    try:
        df = read_parquet(source_path)
    except FileNotFoundError:
        # Intent can precede a failed initial source commit. Keep it for retry.
        return False
    start = pd.Timestamp(pending['start'])
    end = min(pd.Timestamp(pending['end']), now + timedelta(microseconds=1))
    day = datetime(start.year, start.month, start.day, tzinfo=timezone.utc)
    while day < end:
        next_day = day + timedelta(days=1)
        write_pyrmts_raw_shard(df, device_id, now, inserted_range=(max(start, day), min(end, next_day)), day=day)
        day = next_day
    put_object(path, b'{"version": 1, "complete": true}\n', etag=etag)
    return True


def update_source_data() -> int:
    """Conditionally update the monthly original and replay durable tip repairs.

    Uses monthly sharding: data is stored in files like awair-17617/2025-01.parquet.
    Each Lambda invocation only touches the current month's file, reducing write
    amplification as historical months are immutable.

    No-new-readings invocations perform no source write. An earlier interrupted
    pyramid update can still be repaired without waiting for another API reading.
    """
    from pathlib import Path

    # Get the authoritative source for the current UTC month.
    now = datetime.now(timezone.utc)
    source_path = get_monthly_source_path(now)
    device_id = device_id_from_data_path(get_data_base_path())
    print(f'Target file: {source_path} (device {device_id})')

    scratch_dir = Path('/tmp') if os.getenv('AWS_LAMBDA_FUNCTION_NAME') else Path('tmp')
    metadata = {}
    with edit_object(source_path, scratch_dir, metadata=metadata) as tmp_path:
        tmp_path = Path(tmp_path)

        # If file doesn't exist, create empty DataFrame with correct column order
        if not tmp_path.exists():
            print('Creating initial parquet file')
            from awair.storage import FIELDS
            empty_df = pd.DataFrame(columns=FIELDS)
            empty_df.to_parquet(tmp_path, index=False, row_group_size=DEFAULT_ROW_GROUP_SIZE)

        # Use ParquetStorage to manage updates
        with ParquetStorage(str(tmp_path)) as storage:
            # Set row group size for new writes
            storage._row_group_size = DEFAULT_ROW_GROUP_SIZE

            # Get the latest timestamp to determine what data to fetch
            latest_timestamp = storage.get_latest_timestamp()

            if latest_timestamp:
                # Fetch data since the latest timestamp
                # Use UTC-aware datetime for consistency
                if latest_timestamp.tzinfo is None:
                    from_dt = latest_timestamp.replace(tzinfo=timezone.utc)
                else:
                    from_dt = latest_timestamp
                print(f'Fetching data since: {from_dt.isoformat()}')
            else:
                # No existing data in this month's file
                # Start from beginning of month (data will be filtered to this month)
                from_dt = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
                print(f'New month file, fetching from: {from_dt.isoformat()}')

            # Fetch new data (10 minutes into future to ensure we get latest)
            month_end = (now.replace(day=28) + timedelta(days=4)).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
            to_dt = min(now + timedelta(minutes=10), month_end)

            # Check for test mode (limit API requests)
            max_requests = None
            if os.getenv('AWAIR_TEST_MODE'):
                max_requests = int(os.getenv('AWAIR_TEST_MAX_REQUESTS', '1'))
                print(f'Test mode: limiting to {max_requests} API request(s)')

            # Use fetch_date_range for automatic pagination/backfill
            inserted = fetch_date_range(
                from_str=from_dt.isoformat(),
                to_str=to_dt.isoformat(),
                limit=360,
                sleep_s=0.0,  # No sleep needed in Lambda
                storage=storage,
                log=print,  # Use print for CloudWatch logs
                max_requests=max_requests,
            )
            if inserted > 0:
                metadata['last_reading_at'] = pd.Timestamp(storage.read_data()['timestamp'].max()).tz_localize('UTC').isoformat()

        if inserted > 0 and os.environ.get('R2_ENDPOINT_URL'):
            record_pending(source_path, from_dt, to_dt)

        # Preserve source freshness when the API provides no new readings.
        if inserted == 0:
            print('No new records; skipping source write')
            tmp_path.unlink(missing_ok=True)

    if os.environ.get('R2_ENDPOINT_URL'):
        # Include the previous month so an interrupted boundary update
        # remains repairable after the producer moves to the new month.
        previous = now.replace(day=1) - timedelta(days=1)
        repair_pending(get_monthly_source_path(previous), device_id, now)
        repair_pending(source_path, device_id, now)
    elif inserted > 0:
        print('R2_ENDPOINT_URL unset; skipping pyrmts update')

    return inserted


def lambda_handler(event, context):
    """AWS Lambda handler function for scheduled data updates."""
    try:
        print(f"Starting data update at {datetime.now().isoformat()}")

        # Update the authoritative source and repair pyramid output.
        new_records = update_source_data()

        return {
            'statusCode': 200,
            'body': {
                'status': 'success',
                'records_added': new_records,
                'timestamp': datetime.now().isoformat()
            }
        }

    except Exception as e:
        print(f"Error: {str(e)}")
        import traceback
        traceback.print_exc()

        return {
            'statusCode': 500,
            'body': {
                'status': 'error',
                'error': str(e),
                'timestamp': datetime.now().isoformat()
            }
        }
