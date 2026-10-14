# Awair data updater Lambda

Four scheduled Python Lambdas fetch sensor readings each minute. Each updates its lossless monthly original with an ETag-conditional write, then writes the affected daily `raw` pyramid tiles into R2 and invalidates downstream aggregates. Reserved concurrency is one per function; conditional writes also protect against other source writers.

The source is configured independently of the derived pyramid. `AWAIR_SOURCE_ROOT=r2://awair/source` selects private R2 originals for CLI/deployment; `AWAIR_S3_ROOT` and the transitional default `s3://380nwk` continue to select S3. The deployed handler receives the device directory through `AWAIR_DATA_PATH`, and stores `YYYY-MM.parquet` beneath it. Originals preserve timestamps and all six sensor metrics. The pyramid holds minute-bin monoid states and cannot replace the original archive.

## Prepare and deploy

Production is still on S3 until the [migration procedure] is performed. Build a source package without deploying:

```bash
awair lambda deploy -n -v source
```

After stopping the old writer and verifying its final source copy, deploy a selected device against R2:

```bash
AWAIR_DEVICE_ID=17617 AWAIR_SOURCE_ROOT=r2://awair/source \
  awair lambda deploy -v source -s awair-updater-17617 -r 1
```

Explicit `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_ENDPOINT_URL` credentials are required for an R2 original. They are also used for pyramid output, independently of the Lambda's AWS execution-role credentials. The R2-source stack omits S3 data permissions. The package bundles the SDK needed for conditional writes; pandas/pyarrow remain in the Lambda layer.

## Recovery and freshness

Before committing changed original bytes, the producer saves a conditional repair intent alongside the monthly original. A failed daily write or invalidation leaves that intent pending. A later invocation replays affected days from the authoritative original and acknowledges the intent only after all work succeeds. It also checks the previous month's intent so a rollover does not strand a failed update. Concurrent intent updates prevent stale acknowledgement.

When no new readings arrive and no repair is pending, neither originals nor pyramid shards are rewritten. Source metadata records the latest actual reading; migration copies retain the prior original's freshness rather than claiming that copy time is a new sensor observation. Source originals, intents, and rollback checkpoints remain outside the public `pyramid/` file-store allowlist.

```bash
aws logs tail /aws/lambda/awair-updater-17617 --follow
```

[migration procedure]: ../../../specs/s3-to-r2-migration.md
