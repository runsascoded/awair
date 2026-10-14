from hashlib import md5, sha256
from io import BytesIO

import pandas as pd
import pytest
from botocore.exceptions import ClientError
from pandas.testing import assert_frame_equal

from awair import source


class Objects:
    def __init__(self):
        self.data = {}
        self.puts = []
        self.gets = []

    def etag(self, data):
        return f'"{md5(data).hexdigest()}"'

    def get_object(self, *, Bucket, Key):
        self.gets.append((Bucket, Key))
        if (Bucket, Key) not in self.data:
            raise ClientError({'Error': {'Code': 'NoSuchKey'}}, 'GetObject')
        data = self.data[Bucket, Key]
        return {'Body': BytesIO(data), 'ETag': self.etag(data)}

    def put_object(self, **args):
        key = args['Bucket'], args['Key']
        existing = self.data.get(key)
        if args.get('IfNoneMatch') == '*' and existing is not None:
            raise ClientError({'Error': {'Code': 'PreconditionFailed'}}, 'PutObject')
        if 'IfMatch' in args and (existing is None or args['IfMatch'] != self.etag(existing)):
            raise ClientError({'Error': {'Code': 'PreconditionFailed'}}, 'PutObject')
        self.puts.append(args)
        self.data[key] = args['Body']

    def get_paginator(self, operation):
        assert operation == 'list_objects_v2'
        return self

    def paginate(self, *, Bucket, Prefix):
        rows = [{'Key': key, 'Size': len(value), 'ETag': self.etag(value)} for (bucket, key), value in sorted(self.data.items()) if bucket == Bucket and key.startswith(Prefix)]
        for start in range(0, len(rows), 2):
            yield {'Contents': rows[start : start + 2]}


@pytest.fixture
def objects(monkeypatch):
    objects = Objects()
    monkeypatch.setattr(source, 'object_client', lambda scheme: objects)
    return objects


def test_parquet_preserves_original_timestamp_precision_and_metrics(objects):
    frame = pd.DataFrame(
        {
            'timestamp': pd.to_datetime(['2026-09-01T12:00:00.123456789', '2026-09-01T12:00:00.987654321']),
            'temp': [21.5, 22.0],
            'co2': [450, 451],
            'pm10': [1, 2],
            'pm25': [0, 1],
            'humid': [44.5, 45.0],
            'voc': [101, 102],
        }
    )
    source.write_parquet(frame, 'r2://awair/source/awair-17617/2026-09.parquet', row_group_size=1)
    restored = source.read_parquet('r2://awair/source/awair-17617/2026-09.parquet')
    assert_frame_equal(restored, frame)


def test_edit_unchanged_source_does_not_advance_object_freshness(objects, tmp_path):
    objects.data['awair', 'source/x.parquet'] = b'original'
    with source.edit_object('r2://awair/source/x.parquet', tmp_path) as path:
        assert path.read_bytes() == b'original'
    assert objects.puts == []


def test_edit_cancelled_new_source_is_not_created(objects, tmp_path):
    with source.edit_object('r2://awair/source/x.parquet', tmp_path) as path:
        path.write_bytes(b'new')
        path.unlink()
    assert objects.data == {}
    assert objects.puts == []


def test_edit_uses_conditional_create(objects, tmp_path):
    with source.edit_object('r2://awair/source/x.parquet', tmp_path) as path:
        path.write_bytes(b'new')
    assert objects.puts == [
        {
            'Bucket': 'awair',
            'Key': 'source/x.parquet',
            'Body': b'new',
            'ContentType': 'application/vnd.apache.parquet',
            'IfNoneMatch': '*',
        }
    ]


def test_edit_refuses_to_overwrite_a_concurrent_repair(objects, tmp_path):
    objects.data['awair', 'source/x.parquet'] = b'original'
    with pytest.raises(ClientError, match='PreconditionFailed'):
        with source.edit_object('r2://awair/source/x.parquet', tmp_path) as path:
            path.write_bytes(b'updated')
            objects.data['awair', 'source/x.parquet'] = b'concurrent repair'
    assert objects.data == {('awair', 'source/x.parquet'): b'concurrent repair'}
    assert objects.puts == []


def test_failed_edit_does_not_commit_partial_output(objects, tmp_path):
    objects.data['awair', 'source/x.parquet'] = b'original'
    with pytest.raises(RuntimeError, match='interrupted'):
        with source.edit_object('r2://awair/source/x.parquet', tmp_path) as path:
            path.write_bytes(b'partial')
            raise RuntimeError('interrupted')
    assert objects.data == {('awair', 'source/x.parquet'): b'original'}
    assert objects.puts == []


def test_copy_is_byte_identical_and_repeat_run_performs_no_write(objects):
    payload = b'exact original bytes'
    objects.data['380nwk', 'awair-17617/2026-09.parquet'] = payload
    args = ('s3://380nwk/awair-17617/2026-09.parquet', 'r2://awair/source/awair-17617/2026-09.parquet')
    expected = {'source': args[0], 'target': args[1], 'bytes': len(payload), 'sha256': sha256(payload).hexdigest()}
    assert source.copy_verified(*args, expected_etag=objects.etag(payload)) == {**expected, 'outcome': 'copied'}
    assert objects.puts == [
        {
            'Bucket': 'awair',
            'Key': 'source/awair-17617/2026-09.parquet',
            'Body': payload,
            'ContentType': 'application/vnd.apache.parquet',
            'IfNoneMatch': '*',
            'Metadata': {'source_sha256': expected['sha256'], 'source_etag': objects.etag(payload).strip('"')},
        }
    ]
    objects.puts.clear()
    assert source.copy_verified(*args, expected_etag=objects.etag(payload)) == {**expected, 'outcome': 'verified-existing'}
    assert objects.puts == []


def test_copy_refuses_a_changed_source(objects):
    objects.data['380nwk', 'x.parquet'] = b'repaired'
    with pytest.raises(RuntimeError, match='Source changed since listing'):
        source.copy_verified('s3://380nwk/x.parquet', 'r2://awair/source/x.parquet', expected_etag='"old"')
    assert objects.puts == []


def test_copy_refuses_a_different_existing_destination(objects):
    objects.data['380nwk', 'x.parquet'] = b'original'
    objects.data['awair', 'source/x.parquet'] = b'different'
    with pytest.raises(RuntimeError, match='Destination differs from source'):
        source.copy_verified('s3://380nwk/x.parquet', 'r2://awair/source/x.parquet', expected_etag=objects.etag(b'original'))
    assert objects.data == {('380nwk', 'x.parquet'): b'original', ('awair', 'source/x.parquet'): b'different'}
    assert objects.puts == []


def test_explicit_open_month_replacement_checkpoints_old_bytes_and_uses_cas(objects):
    objects.data['awair', 'source/awair-17617/2026-10.parquet'] = b'current'
    objects.data['380nwk', 'awair-17617/2026-10.parquet'] = b'previous'
    checkpoint = f'r2://awair/source/_checkpoints/{sha256(b"previous").hexdigest()}.parquet'
    assert source.copy_verified(
        'r2://awair/source/awair-17617/2026-10.parquet', 's3://380nwk/awair-17617/2026-10.parquet',
        expected_etag=objects.etag(b'current'), checkpoint_root='r2://awair/source/_checkpoints',
    ) == {
        'source': 'r2://awair/source/awair-17617/2026-10.parquet',
        'target': 's3://380nwk/awair-17617/2026-10.parquet',
        'bytes': 7, 'sha256': sha256(b'current').hexdigest(), 'outcome': 'replaced', 'checkpoint': checkpoint,
    }
    assert [(p['Bucket'], p['Key'], p['Body'], p.get('IfMatch'), p.get('IfNoneMatch')) for p in objects.puts] == [
        ('awair', checkpoint.removeprefix('r2://awair/'), b'previous', None, '*'),
        ('380nwk', 'awair-17617/2026-10.parquet', b'current', objects.etag(b'previous'), None),
    ]


def test_checkpointed_replacement_never_clobbers_a_concurrent_destination_edit(objects, monkeypatch):
    objects.data['awair', 'source/x.parquet'] = b'current'
    objects.data['380nwk', 'x.parquet'] = b'previous'
    put = objects.put_object

    def concurrent(**args):
        put(**args)
        if args['Key'].startswith('source/_checkpoints/'):
            objects.data['380nwk', 'x.parquet'] = b'concurrent'

    monkeypatch.setattr(objects, 'put_object', concurrent)
    with pytest.raises(ClientError, match='PreconditionFailed'):
        source.copy_verified(
            'r2://awair/source/x.parquet', 's3://380nwk/x.parquet',
            expected_etag=objects.etag(b'current'), checkpoint_root='r2://awair/source/_checkpoints',
        )
    assert objects.data['380nwk', 'x.parquet'] == b'concurrent'
    assert objects.data['awair', f'source/_checkpoints/{sha256(b"previous").hexdigest()}.parquet'] == b'previous'


def test_migration_device_selection_and_closed_month_replacement_guard(objects, tmp_path):
    import json

    from click.testing import CliRunner

    from awair.cli import awair

    objects.data['380nwk', 'awair-17617/2000-01.parquet'] = b'original'
    objects.data['380nwk', 'awair-137496/2000-01.parquet'] = b'other'
    receipt = tmp_path / 'selected.json'
    result = CliRunner().invoke(awair, ['data', 'migrate-source', '-i', '17617', '-n', '-o', str(receipt)])
    assert result.exit_code == 0, result.output
    assert json.loads(receipt.read_text())['objects'] == [{
        'source': 's3://380nwk/awair-17617/2000-01.parquet', 'target': 'r2://awair/source/awair-17617/2000-01.parquet',
        'bytes': 8, 'etag': objects.etag(b'original'), 'outcome': 'planned',
    }]
    objects.data['awair', 'source/awair-17617/2000-01.parquet'] = b'different'
    result = CliRunner().invoke(awair, ['data', 'migrate-source', '-i', '17617', '-a', '-r', '-k', 'r2://awair/source/_checkpoints', '-o', str(receipt)])
    assert result.exit_code == 1
    assert str(result.exception) == 'Destination differs from source: r2://awair/source/awair-17617/2000-01.parquet'
    assert objects.puts == []


def test_copy_preserves_pre_migration_freshness_metadata(objects):
    objects.data['380nwk', 'x.parquet'] = b'original'
    source.copy_verified(
        's3://380nwk/x.parquet', 'r2://awair/source/x.parquet',
        expected_etag=objects.etag(b'original'), source_last_modified='2026-10-13T18:00:00+00:00',
    )
    assert objects.puts[0]['Metadata'] == {
        'source_sha256': sha256(b'original').hexdigest(), 'source_etag': objects.etag(b'original').strip('"'),
        'source_last_modified': '2026-10-13T18:00:00+00:00',
    }


def test_listing_collects_all_pages_with_source_namespace(objects):
    for i in range(5):
        objects.data['awair', f'source/awair-17617/2000-0{i + 1}.parquet'] = b'data'
    objects.data['awair', 'pyramid/awair-17617/raw/1mo/2000-01.parquet'] = b'aggregate'
    assert source.list_objects('r2://awair/source', 'awair-') == [
        {
            'Key': f'source/awair-17617/2000-0{i + 1}.parquet',
            'Size': 4,
            'ETag': '"8d777f385d3dfec8815d20f7496026dc"',
            'path': f'r2://awair/source/awair-17617/2000-0{i + 1}.parquet',
        }
        for i in range(5)
    ]
    assert objects.gets == []


def test_migration_dry_run_excludes_legacy_pyramids_and_future_without_reading_contents(objects, tmp_path):
    import json

    from click.testing import CliRunner

    from awair.cli import awair

    objects.data = {
        ('380nwk', 'awair-17617/2000-01.parquet'): b'data',
        ('380nwk', 'awair-17617.parquet'): b'legacy',
        ('380nwk', 'awair-17617.parquet.bak'): b'backup',
        ('380nwk', 'awair-17617/2099-12.parquet'): b'future',
        ('380nwk', 'pyramid/awair-17617/raw/1mo/2000-01.parquet'): b'aggregate',
    }
    receipt = tmp_path / 'dry-run.json'
    result = CliRunner().invoke(awair, ['data', 'migrate-source', '-n', '-o', str(receipt)])
    assert result.exit_code == 0, result.output
    expected = {
        'source': 's3://380nwk/awair-17617/2000-01.parquet',
        'target': 'r2://awair/source/awair-17617/2000-01.parquet',
        'bytes': 4,
        'etag': '"8d777f385d3dfec8815d20f7496026dc"',
        'outcome': 'planned',
    }
    assert json.loads(result.output) == expected
    assert json.loads(receipt.read_text()) == {
        'dry_run': True,
        'include_open': False,
        'include_cache': False,
        'planned_objects': 1,
        'complete': True,
        'objects': [expected],
    }
    assert objects.gets == []
    assert objects.puts == []


def test_failed_migration_leaves_incomplete_receipt(objects, tmp_path):
    import json

    from click.testing import CliRunner

    from awair.cli import awair

    objects.data = {
        ('380nwk', 'awair-17617/2000-01.parquet'): b'original',
        ('awair', 'source/awair-17617/2000-01.parquet'): b'different',
    }
    receipt = tmp_path / 'failed.json'
    result = CliRunner().invoke(awair, ['data', 'migrate-source', '-o', str(receipt)])
    assert result.exit_code == 1
    assert str(result.exception) == 'Destination differs from source: r2://awair/source/awair-17617/2000-01.parquet'
    assert json.loads(receipt.read_text()) == {
        'dry_run': False,
        'include_open': False,
        'include_cache': False,
        'planned_objects': 1,
        'complete': False,
        'objects': [],
    }
    assert objects.puts == []


def original_frame():
    return pd.DataFrame({
        'timestamp': pd.to_datetime(['2026-09-30T23:59:00.123456789']),
        'temp': [21.5], 'co2': [450], 'pm10': [1], 'pm25': [0], 'humid': [44.5], 'voc': [101],
    })


def test_storage_conditionally_commits_repairs_with_original_schema(objects):
    from awair.storage import ParquetStorage

    path = 'r2://awair/source/awair-17617/2026-09.parquet'
    before = original_frame()
    source.write_parquet(before, path, row_group_size=1)
    etag = objects.etag(objects.data['awair', 'source/awair-17617/2026-09.parquet'])
    objects.puts.clear()
    replacement = {**before.iloc[0].to_dict(), 'co2': 500}
    with ParquetStorage(path, conflict_action='replace') as storage:
        assert storage.insert_air_data([replacement]) == 0
    expected = before.copy()
    expected['co2'] = 500
    assert_frame_equal(source.read_parquet(path), expected)
    assert [(p['Key'], p['IfMatch']) for p in objects.puts] == [('source/awair-17617/2026-09.parquet', etag)]
    assert source.parquet_file(path).metadata.row_group(0).num_rows == 1


def test_storage_never_commits_a_failed_batch_or_overwrites_concurrent_source(objects):
    from awair.storage import ParquetStorage

    path = 'r2://awair/source/awair-17617/2026-09.parquet'
    before = original_frame()
    source.write_parquet(before, path)
    objects.puts.clear()
    new = {**before.iloc[0].to_dict(), 'timestamp': pd.Timestamp('2026-09-30T23:59:01')}
    with pytest.raises(RuntimeError, match='interrupted'):
        with ParquetStorage(path) as storage:
            assert storage.insert_air_data([new]) == 1
            raise RuntimeError('interrupted')
    assert_frame_equal(source.read_parquet(path), before)
    assert objects.puts == []
    with pytest.raises(ClientError, match='PreconditionFailed'):
        with ParquetStorage(path) as storage:
            assert storage.insert_air_data([new]) == 1
            repaired = before.copy()
            repaired['co2'] = 500
            source.write_parquet(repaired, path)
    assert_frame_equal(source.read_parquet(path), repaired)


def test_source_root_and_discovery_respect_private_namespace_and_pagination(objects, monkeypatch):
    from awair.cli.config import get_data_base_path, list_monthly_files
    from awair.cli.pyramid import _list_source_months

    monkeypatch.setenv('AWAIR_S3_ROOT', 's3://old')
    monkeypatch.setenv('AWAIR_SOURCE_ROOT', 'r2://awair/source/')
    for month in ['2026-03', '2026-01', '2026-02']:
        objects.data['awair', f'source/awair-17617/{month}.parquet'] = b'original'
    objects.data['awair', 'source/awair-17617/2026-03.parquet.pending.json'] = b'intent'
    objects.data['awair', 'source/awair-17617/nested/2026-03.parquet'] = b'nested'
    objects.data['awair', 'pyramid/awair-17617/raw/1mo/2026-03.parquet'] = b'derived'
    assert get_data_base_path(17617) == 'r2://awair/source/awair-17617'
    assert list_monthly_files(get_data_base_path(17617)) == [f'r2://awair/source/awair-17617/2026-0{i}.parquet' for i in range(1, 4)]
    assert _list_source_months(17617) == ['2026-01', '2026-02', '2026-03']
    assert objects.gets == []


def test_genesis_and_raw_builder_read_lossless_private_originals(objects, monkeypatch):
    from awair.cli.pyramid import _build_raw, _compute_genesis_ms
    from awair.pyramid.builder import aggregate_raw, repo_pyramid_config

    monkeypatch.setenv('AWAIR_SOURCE_ROOT', 'r2://awair/source')
    frame = original_frame()
    source.write_parquet(frame, 'r2://awair/source/awair-17617/2026-09.parquet')
    assert _compute_genesis_ms(17617) == int(pd.Timestamp('2026-09-30T23:59:00Z').timestamp() * 1000)
    config = repo_pyramid_config()
    assert_frame_equal(
        _build_raw(config, config.tier('raw'), 17617, '2026-09', None),
        aggregate_raw(frame, device_id=17617, tier=config.tier('raw'), metrics=config.metrics),
    )


def test_migration_includes_device_cache_only_when_requested(objects, tmp_path):
    import json

    from click.testing import CliRunner

    from awair.cli import awair

    objects.data['380nwk', 'devices.parquet'] = b'cached registry'
    receipt = tmp_path / 'cache.json'
    result = CliRunner().invoke(awair, ['data', 'migrate-source', '-c', '-o', str(receipt)])
    assert result.exit_code == 0, result.output
    expected = {
        'source': 's3://380nwk/devices.parquet', 'target': 'r2://awair/source/devices.parquet',
        'bytes': 15, 'sha256': sha256(b'cached registry').hexdigest(), 'outcome': 'copied',
    }
    assert json.loads(result.output) == expected
    assert json.loads(receipt.read_text()) == {
        'dry_run': False, 'include_open': False, 'include_cache': True,
        'planned_objects': 1, 'complete': True, 'objects': [expected],
    }


def test_device_cache_uses_configured_paths_and_access_errors_raise(objects, monkeypatch):
    from datetime import datetime, timezone

    from awair.cli.config import get_devices

    monkeypatch.setenv('AWAIR_SOURCE_ROOT', 'r2://awair/source')
    updated = datetime.now(timezone.utc).isoformat()
    frame = pd.DataFrame([{
        'deviceId': 17617, 'name': 'Gym', 'deviceType': 'awair-element',
        'dataPath': 's3://380nwk/awair-17617.parquet', 'lastUpdated': updated, 'active': True,
    }])
    source.write_parquet(frame, 'r2://awair/source/devices.parquet')
    assert get_devices() == [{**frame.iloc[0].to_dict(), 'dataPath': 'r2://awair/source/awair-17617'}]

    def denied(**kwargs):
        raise ClientError({'Error': {'Code': 'AccessDenied'}}, 'GetObject')

    monkeypatch.setattr(objects, 'get_object', denied)
    with pytest.raises(ClientError, match='AccessDenied'):
        get_devices()


def test_explicit_private_month_path_is_not_redirected_to_default_source(objects, monkeypatch):
    from awair.cli.data import load_device_data

    monkeypatch.setenv('AWAIR_SOURCE_ROOT', 's3://old')
    path = 'r2://awair/source/awair-17617/2026-09.parquet'
    source.write_parquet(original_frame(), path)
    df, description, monthly = load_device_data(None, path)
    assert (description, monthly) == (path, False)
    assert_frame_equal(df, original_frame())


def test_tip_failure_is_repaired_without_new_readings_after_month_boundary(objects, monkeypatch, tmp_path):
    from datetime import datetime, timezone

    from awair.lmbda import updater

    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv('AWS_LAMBDA_FUNCTION_NAME', raising=False)
    monkeypatch.setenv('AWAIR_DATA_PATH', 'r2://awair/source/awair-17617')
    monkeypatch.setenv('R2_ENDPOINT_URL', 'https://r2.example')
    now = datetime(2026, 9, 30, 23, 59, 30, tzinfo=timezone.utc)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now

    monkeypatch.setattr(updater, 'datetime', Clock)
    before = original_frame()
    path = 'r2://awair/source/awair-17617/2026-09.parquet'
    source.write_parquet(before, path)
    new = {**before.iloc[0].to_dict(), 'timestamp': pd.Timestamp('2026-09-30T23:59:20.987654321')}
    fetch_calls = []

    def fetch(**args):
        fetch_calls.append((args['from_str'], args['to_str']))
        return args['storage'].insert_air_data([new])

    monkeypatch.setattr(updater, 'fetch_date_range', fetch)

    def fail(*args, **kwargs):
        raise RuntimeError('pyramid write failed')

    monkeypatch.setattr(updater, 'write_pyrmts_raw_shard', fail)
    with pytest.raises(RuntimeError, match='pyramid write failed'):
        updater.update_source_data()
    expected = pd.concat([before, pd.DataFrame([new])], ignore_index=True)
    assert_frame_equal(source.read_parquet(path), expected)
    assert fetch_calls == [('2026-09-30T23:59:00.123456789+00:00', '2026-10-01T00:00:00+00:00')]
    original_bytes = objects.data['awair', 'source/awair-17617/2026-09.parquet']
    objects.puts.clear()
    now = datetime(2026, 10, 1, 0, 1, tzinfo=timezone.utc)
    monkeypatch.setattr(updater, 'fetch_date_range', lambda **args: 0)
    writes = []

    def write(df, device_id, current, *, inserted_range, day):
        assert_frame_equal(df, expected)
        writes.append((device_id, current, inserted_range, day))

    monkeypatch.setattr(updater, 'write_pyrmts_raw_shard', write)
    assert updater.update_source_data() == 0
    assert writes == [(17617, now, (pd.Timestamp('2026-09-30T23:59:00.123456789Z'), datetime(2026, 10, 1, tzinfo=timezone.utc)), datetime(2026, 9, 30, tzinfo=timezone.utc))]
    assert [(p['Key'], p['Body']) for p in objects.puts] == [('source/awair-17617/2026-09.parquet.pending.json', b'{"version": 1, "complete": true}\n')]
    assert objects.data['awair', 'source/awair-17617/2026-09.parquet'] == original_bytes
    objects.puts.clear()
    writes.clear()
    assert updater.update_source_data() == 0
    assert (objects.puts, writes) == ([], [])


def test_repair_acknowledgement_cannot_erase_concurrent_intent(objects, monkeypatch):
    from datetime import datetime, timezone

    from awair.lmbda import updater

    path = 'r2://awair/source/awair-17617/2026-09.parquet'
    source.write_parquet(original_frame(), path)
    start = datetime(2026, 9, 30, 23, 59, tzinfo=timezone.utc)
    end = datetime(2026, 10, 1, tzinfo=timezone.utc)
    updater.record_pending(path, start, end)
    replacement = []

    def concurrent_write(*args, **kwargs):
        updater.record_pending(path, start, end)
        replacement.append(objects.data['awair', 'source/awair-17617/2026-09.parquet.pending.json'])

    monkeypatch.setattr(updater, 'write_pyrmts_raw_shard', concurrent_write)
    with pytest.raises(ClientError, match='PreconditionFailed'):
        updater.repair_pending(path, 17617, end)
    assert objects.data['awair', 'source/awair-17617/2026-09.parquet.pending.json'] == replacement[0]
