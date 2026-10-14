#!/usr/bin/env python3
"""Test the updater with one API request and no remote object writes."""

import os
import tempfile
from pathlib import Path


class MockSourceEdit:
    def __init__(
        self,
        path: str,
        scratch_dir: Path,
        *,
        metadata: dict[str, str] | None = None,
    ):
        scratch_dir.mkdir(parents=True, exist_ok=True)
        self.tmp_file = tempfile.NamedTemporaryFile(suffix='.parquet', delete=False, dir=scratch_dir)
        self.tmp_path = Path(self.tmp_file.name)
        self.tmp_file.close()

        # If testing with existing data, copy it
        test_data = Path(__file__).parent.parent.parent.parent / 'test' / 'data' / 'snapshot.parquet'
        if test_data.exists():
            import shutil

            shutil.copy(test_data, self.tmp_path)
        else:
            self.tmp_path.unlink()

    def __enter__(self):
        return self.tmp_path

    def __exit__(self, *args):
        # Print stats about the file
        if self.tmp_path.exists():
            import pandas as pd

            df = pd.read_parquet(self.tmp_path)
            print(f'Final file has {len(df)} records')
            if not df.empty:
                print(f'Date range: {df["timestamp"].min()} to {df["timestamp"].max()}')
        # Clean up
        if self.tmp_path.exists():
            self.tmp_path.unlink()


def test_updater() -> dict | None:
    """Test the updater function locally."""
    from unittest.mock import MagicMock, patch

    # Set up environment
    if not os.environ.get('AWAIR_TOKEN'):
        # Try to read from .token file - look in project root (4 levels up from this file)
        project_root = Path(__file__).parent.parent.parent.parent
        token_file = project_root / '.token'
        if token_file.exists():
            os.environ['AWAIR_TOKEN'] = token_file.read_text().strip()
        else:
            print('No AWAIR_TOKEN environment variable or .token file found')
            return

    # Import and test the updater
    from . import updater

    print('Testing lambda updater...')

    # Mock event and context
    event = {}
    context = MagicMock()
    context.aws_request_id = 'test-request-id'

    # Run the handler
    with patch.object(updater, 'edit_object', MockSourceEdit), patch.dict(os.environ, {
        'AWAIR_DATA_PATH': 's3://local-test/awair-17617',
        'AWS_LAMBDA_FUNCTION_NAME': '',
        'R2_ENDPOINT_URL': '',
        'AWAIR_TEST_MODE': os.environ.get('AWAIR_TEST_MODE') or '1',
        'AWAIR_TEST_MAX_REQUESTS': os.environ.get('AWAIR_TEST_MAX_REQUESTS') or '1',
    }):
        result = updater.lambda_handler(event, context)

    print(f'Result: {result}')
    return result


if __name__ == '__main__':
    test_updater()
