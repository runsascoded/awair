# Awair storage and compute audit; proposed S3 → R2 migration

Audit date: 2026-10-13. Recommendation: make R2 the authoritative source store, keep the current Cloudflare serve/cascade stack, and evaluate native Worker ingestion separately from the storage cutover. Disky scans and auth changes are deferred until the storage layout is settled. Historical originals and the device cache have now been copied into private R2; live ingestion and deployed source readers still use S3. The local producer/readers and rollout procedure below are prepared for deployment.

## Implementation checkpoint

- **Steps 1–2, applied:** `r2://awair/source/awair-{id}/YYYY-MM.parquet` holds 45 closed-month originals, 30,220,627 bytes. Every copy was read back and compared byte-for-byte, with SHA-256 and original ETag recorded. A second run verified every existing historical destination without rewriting it. `source/devices.parquet` adds 9,242 bytes. Receipts are in ignored `tmp/source-migration-{copied,rechecked}.json`. All 49 S3 monthly originals remain; the four open-month files have deliberately not been copied while their producers are running.
- **Step 3, implemented locally:** `AWAIR_SOURCE_ROOT` selects the Python source store; `AWAIR_S3_ROOT` and the S3 default remain available during the transition. CLI monthly discovery paginates and honors explicit private paths. Original edits use conditional create/update, preserve full timestamp precision and metric values, and skip writes when unchanged. `ParquetStorage` does not save a failed batch, and replacement-only repairs are saved even when the row count does not grow. Device-cache paths and source-based genesis/backfill discovery work with R2.
- **Producer recovery:** a CAS-written `YYYY-MM.parquet.pending.json` intent precedes the original commit. After the commit, affected daily pyramid tiles are written and invalidated; a CAS acknowledgement follows only after success. The next invocation retries pending work even with zero new API readings, including the preceding month at rollover. Identical concurrent repair intervals get distinct intent IDs, preventing an old acknowledgement from erasing a newer update. No pending work means no pyramid/source rewrite on a no-new-readings tick.
- **Infrastructure/readers:** CDK accepts R2 originals and omits S3 data IAM permissions for that source; explicit R2 credentials are required. The package bundles a recent boto3/botocore so conditional PUTs do not depend on the older managed SDK. Cascade uses its native binding for private R2 originals and conditionally audits their ETags. The standalone freshness monitor uses native R2 HEADs and prefers actual-reading/original-source freshness metadata over migration upload time. Configs are ready for R2; no Worker or producer has been redeployed.
- **Privacy, checked live:** anonymous requests to the actual serve Worker for `/files/get?path=source/awair-17617/2026-09.parquet` and `/files/list?prefix=source/` returned prefix-denial JSON, without original bytes or listings. The frontend's corresponding paths serve the SPA, so they are not the backend download test. The public file-store allowlist remains `pyramid/`. This copy does not make originals public.
- **Verification:** Python source/CLI tests and real CDK template checks cover byte identity, nanosecond timestamps, pagination, concurrent edits, failed batches, source-only repairs, device caches, month-boundary recovery, and checkpointed rollback. Cascade tests cover native reads, conditional rechecks, changed/empty/missing source input, partial repairs, and source-freshness metadata. Both Worker packages typecheck and bundle with `wrangler deploy --dry-run`. Local Lambda packaging succeeds without duplicating pandas/pyarrow from the managed layer.
- **Remaining:** the ordered live cutover below, sustained verification, an isolated deployed native Worker ingester experiment, compute selection, and eventual S3 retirement. The spec remains pending. Disky's scan-export handoff is intentionally untouched. The README also references a public S3 OG image; retiring original-data prefixes is not authorization to delete the shared `380nwk` bucket or unrelated assets.

## Live cutover (applied 2026-12-25)

Authorized by Ryan 2026-12-25 ("let's finish the cutover"), after the privacy-auth work found the S3 originals anonymously readable (per-minute CO₂).

1. Closed-month recheck: 45 existing R2 copies re-verified byte-for-byte; 8 newly closed months (2026-10/11 × 4 devices) copied and verified (`tmp/source-migration-recheck-20261225.json`).
2. Gym (17617) alone: rule disabled + concurrency 0 at 14:26:29 UTC; S3 unchanged and no invocations over the following 320 s; open month copied (583,301 B, `tmp/source-cutover-17617.json`); deployed with `AWAIR_SOURCE_ROOT=r2://awair/source` (`AWAIR_DATA_PATH=r2://awair/source/awair-17617.parquet`); concurrency 1 + rule re-enabled explicitly at 14:34:25 (CloudFormation left both as paused, as predicted). First tick backfilled the 8 paused minutes; R2 original + `pyramid/…/raw/1d` tip written each minute; S3 untouched.
3. BR, Desk, RT together after Gym validated: paused 14:38:53–58; quiescent after 320 s (RT's last run 14:38:12–14 preceded its pause); open months copied (612,405 / 648,346 / 531,226 B, each equal to S3's size at pause); deployed; resumed 14:49:30–36. All four then showed R2 `last_reading_at` < 2 min old, S3 ETags unchanged since pause, no errors.
4. `awair-cascade` deployed with `RAW_SOURCE_ROOT = "r2://awair/source"` (version `ccc6bfe8`), and `awair-monitor` with the `SOURCE` R2 binding (version `081a21f3`). Serve `/health` afterwards: every device's pyramid rungs present, 0 pending; raw tips < 1 min old.
5. `s3://380nwk` bucket policy narrowed: `awair-*.parquet` removed from the public `GetObject` statement (now `devices.parquet` + `awair/og-image.jpg` only; before/after in `tmp/s3-380nwk-policy-{before,after}.json`). Anonymous GETs of `awair-*/YYYY-MM.parquet` now 403.
6. CLI default flipped: `get_source_root()` defaults to `r2://awair/source` (`AWAIR_S3_ROOT` is a legacy override), so a plain `awair lambda deploy` can't silently point a producer back at S3.

Side effect: the old monitor read S3 freshness, so paused/cut-over devices raised Pushover "stale" alerts until the new monitor was deployed (~30 min window).

Remaining: sustained verification; then retire (delete) the frozen S3 `awair-*/` originals, keeping the shared `380nwk` bucket and its unrelated objects; the native Worker ingester experiment and compute choice are unchanged.

OG images, 2027-01-01: `www-ci`'s deploy job had shipped `dist` without `www/functions/` since `ca81df9` (2026-08-16), so the Pages Functions (per-URL `og:image` rewrite, `/og` cards) never ran, and every unfurl used `s3://380nwk/awair/og-image.jpg`, the hourly `awair-og` Lambda's screenshot (which had been capturing an empty chart). The deploy job now checks out and installs before `pages deploy`, and checks `/og` serves a PNG; `index.html`'s static `og:image` is `https://air.rbw.sh/og`. Once that's live, the `awair-og` stack and the S3 `awair/og-image.jpg` + `devices.parquet` objects (nothing reads the latter; the dashboard uses `/devices`) can retire with the originals. The dead S3 test in `AwairChart.test.ts` is gone.

## Prepared live cutover and rollback

Deployments, schedule/concurrency changes, and replacement of authoritative data require the user's rollout authorization. The previous permission to roll out the gap fix does not itself authorize this new storage cutover. All preparation and historical copying above is complete before that gate.

1. Re-run the closed-month copy/check before deploying. A repaired S3 historical original differing from its R2 destination must be investigated rather than silently overwritten. The migration CLI rejects that drift.
2. Migrate one producer at a time (Gym 17617, then the other three after validation). Disable its EventBridge rule, set reserved concurrency to zero, and let any running invocation finish before taking the final snapshot. Account for the deployed 300-second timeout when proving there can be no remaining old writer. Record the pause and source ETag; queued invokes must not resume against the old source.
3. With that device stopped, run `awair data migrate-source -a -i 17617 -o tmp/source-cutover-17617.json`. This verifies closed originals and copies the final open month byte-for-byte. If an earlier partial attempt left a differing open destination, use the explicit checkpointed replacement only after establishing which source is authoritative; closed destinations remain protected even with `--replace-open`.
4. Deploy the source package for that device with `AWAIR_DEVICE_ID=17617 AWAIR_SOURCE_ROOT=r2://awair/source awair lambda deploy -v source -s awair-updater-17617 -r 1`. The resulting Lambda path is in the private source namespace. Explicitly restore concurrency and the EventBridge rule after deployment rather than relying on CloudFormation to repair manually changed properties. Verify successful new readings, original R2 metrics/timestamps, daily pyramid output, and absence of S3 drift before advancing to the next device.
5. Deploy cascade's prepared R2 config once closed originals have been verified. Its first audit changes the source-evidence URI from S3 to R2 and may rebuild historical daily tiles; this is expected, not new sensor data. Verify source snapshots, gaps, all derived metrics, and converged coverage. Deploy the standalone freshness monitor's new binding/config only once all four open originals exist and their metadata reflects actual source freshness. No manual Pushover test is needed for the migration.
6. Switch routine CLI environments to `AWAIR_SOURCE_ROOT=r2://awair/source`. Device-cache refresh writes to the selected store; D1 device metadata remains a separate explicit `seed-devices`/apply flow. Do not claim the refresh command automatically dual-writes D1. Leave S3 originals intact while observing source/pyramid freshness and catch-up behavior. Only retire them after the later recovery/sustained-verification step.

For rollback, stop the R2 producer and finish in-flight work before taking a verified latest source snapshot. Restore its open original to S3 using `awair data migrate-source -a -i 17617 -r -k r2://awair/source/_checkpoints -s r2://awair/source -t s3://380nwk -o tmp/source-rollback-17617.json`. Replacement first copies the prior destination bytes to `source/_checkpoints/{sha256}.parquet`, verifies that immutable checkpoint, then uses the prior destination ETag for conditional replacement and verifies the new bytes. A concurrent destination edit aborts rather than losing it. Switch the producer back to its S3 source and resume only after validation; restore reader configs as necessary. Neither migration nor rollback deletes source originals or checkpoints.

`awair pyramid build --from-s3` is now `--from-source` (the `-s` shorthand is unchanged). Python source helpers were renamed around the selected source rather than S3; internal callers have been updated. This local checkpoint is intended for source deployment, not a PyPI release of the existing version. Published-package deployment now takes its handler from that installed package rather than mixing the latest local handler with older modules; private R2 source deployment requires `-v source` until a compatible release is published. The local `awair lambda test` adapter has also been updated to intercept source edits and disable remote pyramid writes, so the storage change does not accidentally turn that test into a real source writer.

## Applied cleanup

Deleted these eight obsolete objects from `s3://380nwk` after the user approved step 1:

- `awair-137496.parquet`
- `awair-137496.parquet.bak`
- `awair-137496.parquet.bak-20251201`
- `awair-137506.parquet`
- `awair-137506.parquet.bak`
- `awair-17617.parquet`
- `awair-17617.parquet.bak`
- `awair-17617.parquet.bak-20251201`

These held 1,093,678 rows and 19,269,080 bytes (18.38 MiB). Every row, including every stored metric, matched the retained monthly shards: zero missing rows and zero conflicting rows. The cleanup checked the audited source and replacement ETags again, verified local copies against object size and MD5, and conditionally deleted each legacy object with `IfMatch`. The bucket has versioning disabled. Local copies, the comparison report, and the deletion receipt are under ignored `tmp/s3-legacy-audit/`. The post-delete inventory contains all 49 monthly shards; `devices.parquet` was retained.

## Current architecture and measured size

`Awair API → Lambda ×4 → original monthly Parquet in S3 → daily minute-bin pyramid tips in R2 → CFW cascade + D1 → R2 pyramid shards → CFW serve → dashboard`.

The S3 originals are still load-bearing: Lambda reads and updates the open month; cascade fetches closed months to reconcile empty days, detect source repairs, and rebuild downstream shards. Python analysis/backfill commands also default to these files. R2's `raw` tier contains minute-bin monoid states, not the original readings; those aggregates cannot replace the originals losslessly. The dashboard already queries R2 through `awair-serve`, so moving the originals primarily changes ingestion, repair, and operational dependencies rather than the chart's normal read path.

Live inventory at 2026-10-13 18:58 UTC:

| Store | Objects | Bytes | Largest object |
|---|---:|---:|---:|
| S3 Awair data prefixes | 49 | 31,455,170 | 803,762 |
| R2 bucket `awair`, including superseded objects | 1,127 | 128,578,433 | 1,558,277 |

S3 is in `us-east-1`. R2's dashboard reports Eastern North America. R2 has no custom domain and its public development URL is disabled. `awair-serve` currently exposes anonymous pyramid queries and `/files/get` downloads, with the file store enforcing the `pyramid/` prefix on both listing and reads. A separate `source/` prefix can hold originals without being exposed by that file route; this boundary must remain explicit and be checked in migration validation.

The producer Lambdas are Python 3.12, x86_64, 512 MB, and 300-second timeout. A CloudWatch Insights query over the preceding 24 hours found 5,759 REPORT events across four devices; maximum reported memory was approximately 240.3 MiB for each function. Mean duration was 1.62–1.74 seconds, p95 1.87–2.20 seconds, and maximum wall duration 63.6–64.0 seconds. This establishes that the existing Python implementation cannot be transplanted unchanged into a 128 MB isolate; it does not establish a 240 MiB requirement for a native JS ingester. The durations are wall time, not measured CPU time.

Raw inventories, Lambda configuration, the regional pricing catalog, and the runtime query results are saved under ignored `tmp/storage-compute-audit/`.

## Historical evidence

The read skill resolved `claude:b2ebe38c-6cc7-4f0b-8d91-c58cc53feaa9`, cwd `/Users/ryan/c/awair`, through transcript line 24,377 at 2026-10-11 01:46:43 UTC. Its incremental handoff was already read; `read-cursor` reported `THEM` because Claude has not read the newer Codex work. Historical prose was searched separately for runtime decisions. Relevant source specs were read before drawing the following conclusions:

- Git history shows Awair's Lambda updater in July 2025, the first CFW query worker on 2026-05-24, and the R2 piggyback on 2026-05-25. The producer predates the Cloudflare query stack; this is not evidence of a producer being moved from CFW to Lambda because of RAM.
- Claude's 2026-07-10 message at transcript line 9,234 explicitly proposed moving Lambda's source read/merge/write from S3 to R2. Its cascade resource review estimated small working sets and judged the paid Worker adequate. Those estimates were not a production memory profile, and its historic quota statements should not be treated as current documentation.
- The 2026-08-11 review at lines 12,637 and 12,642 considered moving cascade to `pyrmts_ops.LambdaApp` to reuse the Python materialization, invalidation, GC, and rebuild machinery. It recommended retaining the CFW cascade immediately and deferred the Lambda alternative. The current code confirms cascade still runs on CFW.
- The deployed 2026-08-31 rung-density change records 196 ms CPU and 20 seconds wall time during its backfill burst, with no resource failure. The October reconciliation issue was addressed by batching independent R2 reads so work fit the application's 25-second wall budget; it was not a recorded RAM-driven move to Lambda.
- A separate ctbk incident is documented in `~/c/hccs/ctbk/specs/avail-v3-cascade-streaming.md`: the 2026-07-05 spatial cascade attempted millions of output buckets and OOMed. That workload is substantially larger than Awair. It is a plausible source of the remembered problem, but the user’s recollection cannot be conclusively attributed to it. Old ctbk specs saying paid Workers have 512 MB are incorrect under the current documented 128 MB limit.

No evidence of an Awair CFW → Lambda migration caused by RAM was found in the available main Claude transcript, its local subagent logs, the relevant specs, or the inspected Git history. This is a bounded historical finding, not proof that no unrecorded experiment happened elsewhere.

## Current limits and local resource replay

Current [Workers limits] document 128 MB per isolate on both free and paid plans, including JS and Wasm memory and shared across concurrent requests in an isolate. Paid cron triggers running more frequently than hourly have a 30-second CPU allowance; cron wall duration can be up to 15 minutes. Network waits do not consume CPU allowance. Awair's own `TOTAL_BUDGET_MS=25000` is a wall-clock scheduling budget, not the platform CPU measurement.

The largest original is Desk May 2026: 803,762 bytes and 43,972 readings, producing 43,971 populated minute bins. A day from that source has 1,434 readings and encodes to 33,703 bytes in the original schema. The largest pyramid object is that same device/month's `raw/1mo` shard.

Local Node replay used the current `sourceRows` and `encodeShard` implementations:

| Input | Sampled heap after decode | After aggregation | After encoding | Local CPU |
|---|---:|---:|---:|---:|
| One original day | 7.6 MiB | 10.6 MiB | 13.3 MiB | 51 ms |
| Whole original month | 24.9 MiB | 111.0 MiB | 174.1 MiB | 460 ms |
| Whole pyramid month | 62.0 MiB | 62.0 MiB | 105.1 MiB | 321 ms |

These are sampled Node heap values, including baseline memory, not deployed Workers peak memory or CPU. The whole-original-month encoding scenario deliberately encodes one full monthly pyramid; the actual reconciliation path encodes daily outputs. Garbage collection timing changes the sampled values, and an earlier 96 MiB Node old-space cap failed. The result demonstrates material object/column expansion from small compressed files, not a proven production OOM.

All three cases also returned 200 in local workerd/Miniflare: daily decode/aggregate/encode 26 ms, monthly reconciliation with daily encodings 383 ms, and monthly pyramid decode/re-encode 213 ms. The local runtime is workerd via Miniflare 3.20250718.3, without real R2 network latency; this checks runtime compatibility and local timing, not deployed Cloudflare quota compliance. The memory evidence favors daily bounded ingestion and row-group/chunked historical processing. A deployed isolated-prefix spike remains necessary before retiring Lambda.

## Pricing and performance

[R2 pricing] lists Standard storage at $0.015/GB-month, Class A at $4.50/million, Class B at $0.36/million, and no egress charge. The Standard free allowance is 10 GB-month storage, one million Class A operations, and ten million Class B operations per month, shared with the account's other usage; billing units are rounded. The current [AWS S3 regional price catalog] lists `us-east-1` Standard at $0.023/GB-month for the first 50 TB, PUT/COPY/POST/LIST at $0.005/1,000 and GET/other requests at $0.0004/1,000. R2's GB-month rate is about 35% lower. At Awair's size, storage-rate differences are tiny; operations and compute are more consequential.

Public versus private visibility does not determine egress billing. A private S3 source fetched by a Cloudflare backend still sends bytes out of AWS; a private R2 object fetched by Lambda still has free R2 egress. AWS offers the first 100 GB/month of internet data transfer aggregated across services/regions with stated exceptions; this audit did not inspect account-wide usage or actual bills. R2's free egress does not waive AWS's outbound transfer charges when Lambda uploads into R2.

Storage and compute are independent decisions. Lambda can use R2's S3-compatible endpoint, and already does so for pyramid tips. Moving its continually rewritten monthly originals to R2 would change previously AWS-local source I/O into cross-cloud transfers and increase AWS outbound volume relative to the small daily tip upload. That is acceptable as a short transition if measured, but supports adopting daily originals rather than treating the historical monthly layout as the permanent hot-write layout.

[How R2 works] identifies bucket location, request origin, and access pattern as performance factors. CF-native bindings remove the public HTTP/SigV4 source hop, but R2 is not automatically faster for every client. No controlled S3-versus-R2 latency benchmark was run in this audit. The main chart's R2 serving benefit is already present.

## Proposed migration sequence

1. **Define the authoritative source namespace.** Use private `r2://awair/source/awair-{id}/…` for lossless originals, separate from derived `pyramid/`. Preserve original timestamps and every metric; minute-bin monoids are not an archive substitute. Existing closed months can retain their exact monthly Parquet bytes, while new ingestion should favor daily originals. Keep source metadata outside public download allowlists.
2. **Copy and verify historical originals.** Copy the retained closed S3 months byte-for-byte, verify content digests and row/metric coverage, and record provenance. Treat the open month separately: an inventory captured during ingestion is not a consistent final copy. Do not delete authoritative S3 originals on the basis of the legacy cleanup audit.
3. **Cut source readers and writers over independently from compute.** First give the existing Python producer a configurable R2 source store; update CLI analysis/backfill, device-cache handling, cascade closed-source reads/audits, and any live S3 freshness monitor. Cascade should use the R2 binding rather than a newly public source URL. Keep conditional writes: Lambda reserved concurrency serializes its own calls, but not CLI repairs or other writers. Account for crashes between original writes, invalidation, and derived writes so retries can restore the pyramid even when no new API records arrive.
4. **Validate a native Worker ingester in an isolated source/pyramid namespace.** Process daily originals; serialize or conditionally update per-device writes, bound API catch-up and retry work, preserve full timestamp precision, and retain the no-new-readings/no-write freshness behavior. Compare original readings and all derived metric counts/sums/squared sums against the existing producer. Replay month boundaries, empty days, outages, rate limits, late data, producer overlap, source repairs, and failed writes. Measure actual deployed CPU, memory-limit outcomes, wall latency, and operation volume. Do not double Awair API polling merely for a shadow comparison: replay captured responses or partition ownership.
5. **Choose compute on evidence.** Prefer CFW + R2 if the bounded native ingester passes. Keep Lambda + R2 if retaining Python materially reduces maintenance or the deployed experiment fails. Retain existing CFW cascade/serve unless a separate need for Python's bulk tooling justifies changing them; local CLI/bulk rebuilds can continue against R2 without putting every historical rebuild into a single cron invocation.
6. **Retire S3 after sustained verification and a recovery checkpoint.** Check all readers, freshness monitors, periodic jobs, and CLI paths; stop S3 writes and verify there is no drift before removing remaining S3 originals. Only then add the final R2 source and pyramid layout to disky's public metadata scans. Its direct-public preview/download support and metadata-only fallback already work; enabling native R2 public access is unnecessary.

The preferred end state is `Awair API → bounded native CFW ingest → private R2 originals → CFW cascade + D1 → R2 pyramid → CFW serve`, with local Python tooling for audits, backfills, and repair. Lambda + R2 is a valid intermediate or fallback. Keeping Lambda does not imply that disky's data scan must live in AWS; scan the authoritative object stores chosen by the migration.

[Workers limits]: https://developers.cloudflare.com/workers/platform/limits/
[R2 pricing]: https://developers.cloudflare.com/r2/pricing/
[AWS S3 regional price catalog]: https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-1/index.json
[How R2 works]: https://developers.cloudflare.com/r2/how-r2-works/
