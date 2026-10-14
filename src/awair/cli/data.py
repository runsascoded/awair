"""Data analysis and management commands."""

from __future__ import annotations

import pandas as pd
from click import ClickException, echo, option

from ..dt import dt_range_opts
from ..source import copy_verified, list_objects, read_parquet, write_parquet
from ..storage import ParquetStorage
from .base import awair
from .common_opts import device_id_opt
from .config import (
    data_path_opt,
    err,
    list_monthly_files,
    load_monthly_data,
)


@awair.group
def data():
    """Analyze archived data."""
    pass


@data.command('migrate-source')
@option('-a', '--include-open', is_flag=True, help='Also copy the open month snapshot; it is not a final cutover checkpoint.')
@option('-c', '--include-cache', is_flag=True, help='Also copy the devices.parquet cache byte-for-byte.')
@option('-i', '--device-id', type=int, help='Copy originals only for this device (for a serialized live cutover).')
@option('-k', '--checkpoint-root', type=str, help='Private R2 source/_checkpoints prefix required when replacing an open month.')
@option('-n', '--dry-run', is_flag=True, help='List planned copies without reading Parquet contents or writing objects.')
@option('-o', '--output', type=str, required=True, help='Local JSON receipt path (written after each verified copy).')
@option('-r', '--replace-open', is_flag=True, help='Conditionally replace a differing open month after checkpointing its old bytes.')
@option('-s', '--source-root', default='s3://380nwk', show_default=True)
@option('-t', '--target-root', default='r2://awair/source', show_default=True)
def migrate_source(
    include_open: bool,
    include_cache: bool,
    device_id: int | None,
    checkpoint_root: str | None,
    dry_run: bool,
    output: str,
    replace_open: bool,
    source_root: str,
    target_root: str,
) -> None:
    """Copy lossless monthly source files byte-for-byte with verification.

    Existing identical destinations are reused. Differing destinations and
    source changes are refused. Pyramid shards and legacy backups are excluded.
    """
    import json
    import re
    from datetime import datetime, timezone
    from pathlib import Path

    current_month = datetime.now(timezone.utc).strftime('%Y-%m')
    source_root, target_root = source_root.rstrip('/'), target_root.rstrip('/')
    if source_root == target_root:
        raise ClickException('Source and target roots must differ')
    if replace_open and (not include_open or checkpoint_root is None):
        raise ClickException('--replace-open requires --include-open and --checkpoint-root')
    if checkpoint_root is not None and not replace_open:
        raise ClickException('--checkpoint-root requires --replace-open')
    objects = list_objects(source_root)
    planned = []
    for obj in sorted(objects, key=lambda row: row['path']):
        relative = obj['path'].removeprefix(source_root + '/')
        match = re.fullmatch(r'awair-(\d+)/(\d{4}-(?:0[1-9]|1[0-2]))\.parquet', relative)
        cache = include_cache and relative == 'devices.parquet'
        if not cache and (match is None or (device_id is not None and int(match[1]) != device_id) or match[2] > current_month or (match[2] == current_month and not include_open)):
            continue
        planned.append({
            'source': obj['path'], 'target': f'{target_root}/{relative}', 'bytes': obj['Size'], 'etag': obj['ETag'],
            **({'last_modified': obj['LastModified'].isoformat()} if 'LastModified' in obj else {}),
        })
    receipt = Path(output)
    receipt.parent.mkdir(parents=True, exist_ok=True)
    results = []
    document = {
        'dry_run': dry_run, 'include_open': include_open, 'include_cache': include_cache, 'planned_objects': len(planned),
        'complete': False, 'objects': results,
    }
    receipt.write_text(json.dumps(document, indent=2) + '\n')
    for row in planned:
        if dry_run:
            result = {**row, 'outcome': 'planned'}
        else:
            result = copy_verified(
                row['source'], row['target'], expected_etag=row['etag'], source_last_modified=row.get('last_modified'),
                checkpoint_root=checkpoint_root if replace_open and row['source'].endswith(f'/{current_month}.parquet') else None,
            )
        results.append(result)
        receipt.write_text(json.dumps(document, indent=2) + '\n')
        echo(json.dumps(result))
    document['complete'] = True
    receipt.write_text(json.dumps(document, indent=2) + '\n')


def load_device_data(device_id: str | None, data_path: str) -> tuple[pd.DataFrame, str, bool]:
    """Load device data, trying monthly files first then falling back to single file.

    Args:
        device_id: Device ID (string or numeric)
        data_path: Data path (may be single file or base directory)

    Returns:
        Tuple of (DataFrame, source_description, is_monthly)
    """
    # The option callback already resolves the selected device. Honor an
    # explicit path instead of redirecting a private R2 path to the default S3 root.
    base_path = data_path.removesuffix('.parquet')
    monthly_files = list_monthly_files(base_path)
    if monthly_files:
        df = load_monthly_data(base_path)
        source = f'{base_path}/ ({len(monthly_files)} monthly files)'
        return df, source, True

    # Fall back to single file
    storage = ParquetStorage(data_path)
    df = storage.read_data()
    return df, data_path, False


@data.command
@device_id_opt
@data_path_opt
def info(device_id: str | None, data_path: str):
    """Show data file information.

    Automatically detects and reads from monthly sharded files if available,
    falling back to single-file format.
    """
    df, source, is_monthly = load_device_data(device_id, data_path)

    echo(f'Data source: {source}')

    if df.empty:
        echo('No data found')
        return

    echo(f'Total records: {len(df):,}')

    df['timestamp'] = pd.to_datetime(df['timestamp'])
    earliest = df['timestamp'].min()
    latest = df['timestamp'].max()
    echo(f'Date range: {earliest} to {latest}')

    if is_monthly:
        # Show per-month breakdown
        base_path = source.split(' (')[0]
        monthly_files = list_monthly_files(base_path)
        echo('\nMonthly files:')
        for f in monthly_files:
            month_name = f.split('/')[-1].replace('.parquet', '')
            month_df = read_parquet(f)
            echo(f'  {month_name}: {len(month_df):,} records')


@data.command
@device_id_opt
@data_path_opt
@dt_range_opts()
@option('-n', '--count', default=10, help='Number of largest gaps to show')
@option('-m', '--min-gap', type=int, help='Minimum gap size in seconds to report')
def gaps(
    device_id: str | None,
    data_path: str,
    from_dt: str | None,
    to_dt: str | None,
    count: int,
    min_gap: int | None,
):
    """Find and report the largest timing gaps in the data.

    Automatically detects and reads from monthly sharded files if available.
    """
    df, source, _ = load_device_data(device_id, data_path)

    if df.empty:
        err('No data found')
        return

    # Filter by date range if specified (parsing already handled by option callbacks)
    if from_dt or to_dt:
        df['timestamp'] = pd.to_datetime(df['timestamp'])
        if from_dt:
            from_timestamp = pd.to_datetime(from_dt)
            df = df[df['timestamp'] >= from_timestamp]
        if to_dt:
            to_timestamp = pd.to_datetime(to_dt)
            df = df[df['timestamp'] <= to_timestamp]

        if df.empty:
            err('No data in specified date range')
            return
    else:
        df['timestamp'] = pd.to_datetime(df['timestamp'])

    # Sort by timestamp
    df = df.sort_values('timestamp').reset_index(drop=True)

    # Calculate gaps
    df['prev_timestamp'] = df['timestamp'].shift(1)
    df['gap_seconds'] = (df['timestamp'] - df['prev_timestamp']).dt.total_seconds()

    # Filter for significant gaps (skip first row which has NaN gap)
    gaps_df = df[df['gap_seconds'].notna()].copy()

    if min_gap is not None:
        gaps_df = gaps_df[gaps_df['gap_seconds'] >= min_gap]

    gaps_df = gaps_df.sort_values('gap_seconds', ascending=False)

    if gaps_df.empty:
        if min_gap is not None:
            echo(f'No gaps >= {min_gap} seconds found')
        else:
            echo('No gaps found')
        return

    # Show summary
    date_range = f'{df["timestamp"].min().date()} to {df["timestamp"].max().date()}'

    echo(f'Gap analysis for {source}')
    echo(f'Date range: {date_range}')
    echo(f'Total records: {len(df)}')

    if min_gap is not None:
        filtered_gaps = len(gaps_df)
        total_gap_time = gaps_df['gap_seconds'].sum()
        echo(f'Gaps >= {min_gap}s: {filtered_gaps}')
        echo(f'Total gap time: {total_gap_time / 60:.1f} minutes')

    echo()

    # Show largest gaps
    num_to_show = min(count, len(gaps_df))
    echo(f'Top {num_to_show} largest gaps:')
    for i, row in gaps_df.head(count).iterrows():
        gap_min = row['gap_seconds'] / 60
        prev_ts = row['prev_timestamp'].strftime('%Y-%m-%d %H:%M:%S')
        curr_ts = row['timestamp'].strftime('%Y-%m-%d %H:%M:%S')
        echo(f'{gap_min:5.1f}m gap: {prev_ts} -> {curr_ts}')


@data.command
@device_id_opt
@data_path_opt
@dt_range_opts()
def hist(
    device_id: str | None,
    data_path: str,
    from_dt: str | None,
    to_dt: str | None,
):
    """Generate histogram of record counts per day.

    Automatically detects and reads from monthly sharded files if available.
    """
    df, _, _ = load_device_data(device_id, data_path)

    if df.empty:
        err('No data found')
        return

    # Ensure timestamp is datetime
    df['timestamp'] = pd.to_datetime(df['timestamp'])

    # Filter by date range if specified (parsing already handled by option callbacks)
    if from_dt or to_dt:
        if from_dt:
            from_timestamp = pd.to_datetime(from_dt)
            df = df[df['timestamp'] >= from_timestamp]
        if to_dt:
            to_timestamp = pd.to_datetime(to_dt)
            df = df[df['timestamp'] <= to_timestamp]

        if df.empty:
            err('No data in specified date range')
            return

    # Extract date and count records per day
    df['date'] = df['timestamp'].dt.date
    daily_counts = df.groupby('date').size().reset_index(name='count')

    # Sort by date and display
    daily_counts = daily_counts.sort_values('date')

    for _, row in daily_counts.iterrows():
        echo(f'{row["count"]:7d} {row["date"]}')


# Default row group size for monthly shards
# 5000 rows = ~3.5 days at 1-minute intervals = ~80KB per RG
# Monthly files have ~40-44k rows = ~8-9 RGs, good granularity for caching
DEFAULT_MONTHLY_ROW_GROUP_SIZE = 5000


@data.command
@device_id_opt
@data_path_opt
@option('-n', '--dry-run', is_flag=True, help='Show what would be done without writing files')
@option('-r', '--row-group-size', type=int, default=DEFAULT_MONTHLY_ROW_GROUP_SIZE,
        help=f'Row group size for output files (default: {DEFAULT_MONTHLY_ROW_GROUP_SIZE})')
def shard(device_id: str | None, data_path: str, dry_run: bool, row_group_size: int):
    """Split single parquet file into monthly shards.

    Reads the existing awair-{deviceId}.parquet file and splits it into
    monthly files: awair-{deviceId}/{YYYY-MM}.parquet

    This reduces Lambda write amplification by allowing updates to only
    touch the current month's file.

    Default row group size is 5000 rows (~3.5 days, ~80KB) for good cache
    granularity. Use --row-group-size to customize.
    """
    # Read existing data
    echo(f'Reading: {data_path}')
    storage = ParquetStorage(data_path)
    df = storage.read_data()

    if df.empty:
        err('No data in file')
        return

    echo(f'Using row_group_size: {row_group_size}')

    # Ensure timestamp is datetime and extract year-month
    df['timestamp'] = pd.to_datetime(df['timestamp'])
    df['year_month'] = df['timestamp'].dt.strftime('%Y-%m')

    # Group by year-month
    groups = df.groupby('year_month')
    echo(f'Found {len(groups)} months of data:')

    # Determine output base path (directory)
    # e.g., s3://380nwk/awair-17617.parquet -> s3://380nwk/awair-17617/
    if data_path.endswith('.parquet'):
        output_base = data_path[:-8]  # Remove .parquet suffix
    else:
        output_base = data_path

    # Process each month
    for year_month, group_df in sorted(groups):
        count = len(group_df)
        output_path = f'{output_base}/{year_month}.parquet'

        date_range = f'{group_df["timestamp"].min().date()} to {group_df["timestamp"].max().date()}'
        echo(f'  {year_month}: {count:,} records ({date_range})')

        if dry_run:
            echo(f'    Would write: {output_path}')
        else:
            # Prepare DataFrame for writing (remove year_month helper column)
            write_df = group_df.drop(columns=['year_month']).sort_values('timestamp').reset_index(drop=True)

            # Write to monthly file
            write_parquet(write_df, output_path, etag=None, engine='pyarrow', row_group_size=row_group_size)
            echo(f'    Wrote: {output_path}')

    total_records = len(df)
    if dry_run:
        echo(f'\nDry run complete. Would shard {total_records:,} records into {len(groups)} monthly files.')
        echo('Run without --dry-run to execute.')
    else:
        echo(f'\nSharded {total_records:,} records into {len(groups)} monthly files.')
        echo(f'Original file preserved: {data_path}')
        echo('After verifying shards, you can delete the original file.')
