"""Lossless source objects, independently of the derived R2 pyramid."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any
from urllib.parse import urlparse

import pandas as pd
import pyarrow.parquet as pq
from boto3 import client
from botocore.exceptions import ClientError

from awair.pyramid.io import _r2_client

if TYPE_CHECKING:
    from mypy_boto3_s3 import S3Client

_UNCONDITIONAL = object()


def object_location(path: str) -> tuple[str, str, str]:
    parsed = urlparse(path)
    if parsed.scheme not in {'s3', 'r2'} or not parsed.netloc or not parsed.path.strip('/'):
        raise ValueError(f'Expected s3://bucket/key or r2://bucket/key, got {path!r}')
    return parsed.scheme, parsed.netloc, parsed.path.lstrip('/')


def object_client(scheme: str) -> S3Client:
    if scheme == 'r2':
        return _r2_client()
    if scheme == 's3':
        return client('s3')
    raise ValueError(f'Unsupported source object scheme: {scheme}')


def read_object(path: str) -> tuple[bytes, str]:
    scheme, bucket, key = object_location(path)
    try:
        result = object_client(scheme).get_object(Bucket=bucket, Key=key)
    except ClientError as exc:
        if exc.response['Error']['Code'] in {'NoSuchKey', 'NotFound', '404'}:
            raise FileNotFoundError(path) from exc
        raise
    return result['Body'].read(), result['ETag']


def put_object(
    path: str,
    data: bytes,
    *,
    etag: str | None,
    content_type: str = 'application/json',
) -> None:
    scheme, bucket, key = object_location(path)
    condition = {'IfNoneMatch': '*'} if etag is None else {'IfMatch': etag}
    object_client(scheme).put_object(Bucket=bucket, Key=key, Body=data, ContentType=content_type, **condition)


def read_parquet(path: str, **kwargs: Any) -> pd.DataFrame:
    if path.startswith(('s3://', 'r2://')):
        data, _ = read_object(path)
        return pd.read_parquet(BytesIO(data), **kwargs)
    return pd.read_parquet(path, **kwargs)


def parquet_file(path: str) -> pq.ParquetFile:
    if path.startswith(('s3://', 'r2://')):
        data, _ = read_object(path)
        return pq.ParquetFile(BytesIO(data))
    return pq.ParquetFile(path)


def write_parquet(
    df: pd.DataFrame,
    path: str,
    *,
    etag: str | None | object = _UNCONDITIONAL,
    **kwargs: Any,
) -> None:
    if path.startswith(('s3://', 'r2://')):
        scheme, bucket, key = object_location(path)
        buf = BytesIO()
        df.to_parquet(buf, index=False, **kwargs)
        condition = {} if etag is _UNCONDITIONAL else {'IfNoneMatch': '*'} if etag is None else {'IfMatch': etag}
        object_client(scheme).put_object(Bucket=bucket, Key=key, Body=buf.getvalue(), ContentType='application/vnd.apache.parquet', **condition)
    else:
        df.to_parquet(path, index=False, **kwargs)


def list_objects(root: str, key_prefix: str = '') -> list[dict]:
    parsed = urlparse(root.rstrip('/'))
    if parsed.scheme not in {'s3', 'r2'} or not parsed.netloc:
        raise ValueError(f'Expected an S3 or R2 source root, got {root!r}')
    scheme, bucket = parsed.scheme, parsed.netloc
    base = parsed.path.strip('/')
    prefix = (base + '/' if base else '') + key_prefix
    return [{**obj, 'path': f'{scheme}://{bucket}/{obj["Key"]}'} for page in object_client(scheme).get_paginator('list_objects_v2').paginate(Bucket=bucket, Prefix=prefix) for obj in page.get('Contents', [])]


@contextmanager
def edit_object(
    path: str,
    scratch_dir: Path,
    *,
    metadata: dict[str, str] | None = None,
) -> Iterator[Path]:
    """Read once, yield a local file, then conditionally commit changed bytes.

    A missing object is created only if still absent. Removing the local file
    explicitly cancels the write (the updater's no-new-readings path).
    """
    scheme, bucket, key = object_location(path)
    try:
        before, etag = read_object(path)
    except FileNotFoundError:
        before, etag = None, None
    scratch_dir.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='awair-source-', dir=scratch_dir) as directory:
        local = Path(directory) / 'source.parquet'
        if before is not None:
            local.write_bytes(before)
        yield local
        if local.exists():
            after = local.read_bytes()
            if after != before:
                condition = {'IfNoneMatch': '*'} if etag is None else {'IfMatch': etag}
                object_client(scheme).put_object(
                    Bucket=bucket,
                    Key=key,
                    Body=after,
                    ContentType='application/vnd.apache.parquet',
                    **({'Metadata': metadata} if metadata is not None else {}),
                    **condition,
                )


def copy_verified(
    source: str,
    target: str,
    *,
    expected_etag: str,
    source_last_modified: str | None = None,
    checkpoint_root: str | None = None,
) -> dict:
    """Copy exact bytes; replacing needs an immutable checkpoint and CAS."""
    data, source_etag = read_object(source)
    if source_etag != expected_etag:
        raise RuntimeError(f'Source changed since listing: {source}')
    digest = sha256(data).hexdigest()
    try:
        existing, target_etag = read_object(target)
    except FileNotFoundError:
        existing, target_etag = None, None
    checkpoint = None
    if existing == data:
        outcome = 'verified-existing'
    else:
        if existing is not None:
            if checkpoint_root is None:
                raise RuntimeError(f'Destination differs from source: {target}')
            scheme, _, key = object_location(checkpoint_root.rstrip('/') + '/check')
            if scheme != 'r2' or not key.startswith('source/_checkpoints/'):
                raise ValueError('Checkpoints must use a private r2://bucket/source/_checkpoints prefix')
            checkpoint = f'{checkpoint_root.rstrip("/")}/{sha256(existing).hexdigest()}.parquet'
            if checkpoint in {source, target}:
                raise ValueError('Checkpoint must differ from source and target')
            copy_verified(target, checkpoint, expected_etag=target_etag)
        scheme, bucket, key = object_location(target)
        condition = {'IfNoneMatch': '*'} if target_etag is None else {'IfMatch': target_etag}
        object_client(scheme).put_object(
            Bucket=bucket,
            Key=key,
            Body=data,
            **condition,
            ContentType='application/vnd.apache.parquet',
            Metadata={
                'source_sha256': digest,
                'source_etag': source_etag.strip('"'),
                **({'source_last_modified': source_last_modified} if source_last_modified is not None else {}),
            },
        )
        copied, _ = read_object(target)
        if copied != data:
            raise RuntimeError(f'Destination verification failed: {target}')
        outcome = 'replaced' if checkpoint is not None else 'copied'
    return {
        'source': source, 'target': target, 'bytes': len(data), 'sha256': digest, 'outcome': outcome,
        **({'checkpoint': checkpoint} if checkpoint is not None else {}),
    }
