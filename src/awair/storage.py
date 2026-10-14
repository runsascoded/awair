from __future__ import annotations

from datetime import datetime
from io import BytesIO
from os.path import exists, getsize

import pandas as pd
import pyarrow.parquet as pq

from awair.source import object_client, object_location, parquet_file, read_object, read_parquet, write_parquet

VAL_FIELDS = ['temp', 'co2', 'pm10', 'pm25', 'humid', 'voc']
FIELDS = ['timestamp'] + VAL_FIELDS


class ParquetStorage:
    def __init__(
        self,
        file_path: str = 'awair.parquet',
        conflict_action: str = 'warn',
    ):
        self.file_path = file_path
        self._batch_df = None
        self._dirty = False
        self.conflict_action = conflict_action
        self._row_group_size = None
        self._source_etag = None

    def __enter__(self):
        """Enter context manager - load existing data into memory."""
        try:
            if self.file_path.startswith(('s3://', 'r2://')):
                data, self._source_etag = read_object(self.file_path)
                file = pq.ParquetFile(BytesIO(data))
            else:
                file = parquet_file(self.file_path)
            self._batch_df = file.read().to_pandas()
            # Ensure existing timestamps are timezone-naive
            self._batch_df['timestamp'] = pd.to_datetime(self._batch_df['timestamp'], utc=True).dt.tz_localize(None)
            # Detect existing row group size
            self._row_group_size = (file.metadata.row_group(0).num_rows or None) if file.metadata.num_row_groups else None
        except FileNotFoundError:
            self._batch_df = pd.DataFrame(columns=FIELDS)
            self._row_group_size = None
        self._dirty = False
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        """Exit context manager - save data if dirty."""
        try:
            if exc_type is None and self._dirty and self._batch_df is not None:
                # Normalize timestamps to naive (remove timezone info) before sorting
                self._batch_df['timestamp'] = pd.to_datetime(self._batch_df['timestamp'], utc=True).dt.tz_localize(None)
                # Sort by timestamp and enforce consistent column order
                final_df = self._batch_df[FIELDS].sort_values('timestamp').reset_index(drop=True)
                # Use existing row group size if detected, otherwise let pandas decide
                options = {'row_group_size': self._row_group_size} if self._row_group_size is not None else {}
                if self.file_path.startswith(('s3://', 'r2://')):
                    options['etag'] = self._source_etag
                write_parquet(final_df, self.file_path, engine='pyarrow', **options)
        finally:
            self._batch_df = None
            self._dirty = False
            self._row_group_size = None
            self._source_etag = None

    def insert_air_data(self, data: list[dict]) -> int:
        """Insert air data into the in-memory batch, returning count of inserted records."""
        if not data or self._batch_df is None:
            return 0

        # Convert new data to DataFrame
        new_df = pd.DataFrame(data)
        # Ensure new timestamps are timezone-naive
        new_df['timestamp'] = pd.to_datetime(new_df['timestamp'], utc=True).dt.tz_localize(None)

        original_df = self._batch_df
        original_count = len(original_df)

        # Combine with existing batch data
        combined_df = pd.concat([self._batch_df, new_df], ignore_index=True)

        # Check for conflicts (same timestamp, different data)
        duplicated_timestamps = combined_df[combined_df.duplicated(subset=['timestamp'], keep=False)]
        if not duplicated_timestamps.empty:
            # Group by timestamp and check if all values match
            conflict_found = False
            for timestamp, group in duplicated_timestamps.groupby('timestamp'):
                unique_rows = group.drop_duplicates()
                if len(unique_rows) > 1:
                    # Found conflicting data for same timestamp
                    conflicts = []
                    for field in VAL_FIELDS:
                        values = unique_rows[field].unique()
                        if len(values) > 1:
                            conflicts.append(f'{field}: {values}')

                    if conflicts:
                        conflict_msg = f'Data conflict at timestamp {timestamp}: {", ".join(conflicts)}'
                        conflict_found = True

                        if self.conflict_action == 'error':
                            raise ValueError(conflict_msg)
                        elif self.conflict_action == 'warn':
                            print(f'WARNING: {conflict_msg}', file=__import__('sys').stderr)
                        # For 'replace' action, we'll keep the new data (last occurrence)

            if conflict_found and self.conflict_action == 'replace':
                # Keep last occurrence (new data)
                self._batch_df = combined_df.drop_duplicates(subset=['timestamp'], keep='last')
            else:
                # Keep first occurrence (existing data)
                self._batch_df = combined_df.drop_duplicates(subset=['timestamp'], keep='first')
        else:
            # No conflicts, just remove exact duplicates
            self._batch_df = combined_df.drop_duplicates(subset=['timestamp'], keep='first')

        inserted_count = len(self._batch_df) - original_count
        if not self._batch_df.equals(original_df):
            self._dirty = True

        return max(0, inserted_count)

    def delete_range(self, from_dt: datetime, to_dt: datetime) -> int:
        """Delete all records in the given time range (inclusive). Returns count of deleted records."""
        if self._batch_df is None or self._batch_df.empty:
            return 0

        # Ensure timestamps are comparable (naive)
        from_dt_naive = from_dt.replace(tzinfo=None) if from_dt.tzinfo else from_dt
        to_dt_naive = to_dt.replace(tzinfo=None) if to_dt.tzinfo else to_dt

        original_count = len(self._batch_df)

        # Keep rows outside the range
        mask = (self._batch_df['timestamp'] < from_dt_naive) | (self._batch_df['timestamp'] > to_dt_naive)
        self._batch_df = self._batch_df[mask].reset_index(drop=True)

        deleted_count = original_count - len(self._batch_df)
        if deleted_count > 0:
            self._dirty = True

        return deleted_count

    def get_latest_timestamp(self) -> datetime | None:
        """Get the latest timestamp in the data."""
        # If we're in a context manager session, use batch data
        if self._batch_df is not None:
            if self._batch_df.empty:
                return None
            return self._batch_df['timestamp'].max()

        # Otherwise read from file/S3
        try:
            df = read_parquet(self.file_path)
            if df.empty:
                return None
            return df['timestamp'].max()
        except FileNotFoundError:
            return None

    def get_record_count(self) -> int:
        """Get total number of records."""
        # If we're in a context manager session, use batch data
        if self._batch_df is not None:
            return len(self._batch_df)

        # Otherwise read from file/S3
        try:
            df = read_parquet(self.file_path)
            return len(df)
        except FileNotFoundError:
            return 0

    def get_data_summary(self) -> dict:
        """Get summary statistics about the data."""
        # If we're in a context manager session, use batch data
        if self._batch_df is not None:
            if self._batch_df.empty:
                return {'count': 0, 'earliest': None, 'latest': None, 'file_size_mb': 0}

            # Get file size
            file_size_mb = self._get_file_size()

            return {
                'count': len(self._batch_df),
                'earliest': self._batch_df['timestamp'].min().to_pydatetime(),
                'latest': self._batch_df['timestamp'].max().to_pydatetime(),
                'file_size_mb': file_size_mb,
            }

        # Otherwise read from file/S3
        try:
            df = read_parquet(self.file_path)

            # Get file size
            file_size_mb = self._get_file_size()

            if df.empty:
                return {'count': 0, 'earliest': None, 'latest': None, 'file_size_mb': file_size_mb}

            return {
                'count': len(df),
                'earliest': df['timestamp'].min().to_pydatetime(),
                'latest': df['timestamp'].max().to_pydatetime(),
                'file_size_mb': file_size_mb,
            }
        except FileNotFoundError:
            return {'count': 0, 'earliest': None, 'latest': None, 'file_size_mb': 0}

    def _get_file_size(self) -> float:
        """Get file size in MB for local, S3, or R2 files."""
        if self.file_path.startswith(('s3://', 'r2://')):
            # Parse S3 path
            scheme, bucket, key = object_location(self.file_path)
            response = object_client(scheme).head_object(Bucket=bucket, Key=key)
            return response['ContentLength'] / (1024 * 1024)
        elif exists(self.file_path):
            return getsize(self.file_path) / (1024 * 1024)
        else:
            return 0

    def read_data(self) -> pd.DataFrame:
        """Read all data as a DataFrame."""
        # If we're in a context manager session, use batch data
        if self._batch_df is not None:
            return self._batch_df.copy()

        # Otherwise read from file/S3
        try:
            return read_parquet(self.file_path)
        except FileNotFoundError:
            return pd.DataFrame(columns=FIELDS)
