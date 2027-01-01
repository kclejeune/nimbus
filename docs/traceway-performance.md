# Performance objectives and alerting

[traceway-performance.json](traceway-performance.json) contains the proposed
Traceway SLO and alert API bodies. These are **not applied automatically on a
Nimbus deploy**. They do not change Traceway's built-in impact badges.

Supply the email destination locally using `TRACEWAY_ALERT_RECIPIENT`; the plan
does not store a personal recipient. The existing maintainer Nix configuration
already sets `SMTP_FROM=noreply+traceway@kclj.io`; the notification channel does
not override the sender.

## Measure headers separately from transfers

Use the `gateway GET /:hash.narinfo` and `gateway GET /nar/:file` child spans,
service `nimbus`, attribute `nimbus.layer=gateway`. Their durations end when the
Worker returns its Response. The outer invocation can include streaming and
background work: one observed download had an 11 ms gateway span and an 18.9 s
outer duration. Do not apply the same latency target to both.

The initial objectives, independently for each route, are:

| Objective                 | Target                            | Notification                                                                        |
| ------------------------- | --------------------------------- | ----------------------------------------------------------------------------------- |
| Response headers          | 95% within 500 ms                 | Info after the allowed slow share is exceeded over both 1 hour and 15 minutes       |
| Header tail               | 99% within 1.5 s                  | Warning after the allowed slow share is exceeded over both 30 minutes and 5 minutes |
| Severe header degradation | Same tail objective               | Critical at 14.4x budget burn over both 1 hour and 5 minutes                        |
| Availability              | 99.9% of responses below HTTP 500 | Critical at 14.4x budget burn over both 1 hour and 5 minutes                        |

For the 99% latency target, 1x burn means 1% of requests exceed 1.5 s and
14.4x means 14.4% do. For 99.9% availability, 14.4x corresponds to 1.44%
server errors. These are burn-rate conditions, not configurable replacements
for Traceway's Good/Medium/High/Critical badge boundaries.

Traceway's span SLOs use retained, sampled traces. A quiet window or a small
sample cannot establish a stable percentile; compare against the header timing
logs and use longer windows when needed. Availability does not detect a body
failure after a 200 response: also investigate `nimbus.store_transport`,
`nimbus.stream` errors and captured exceptions. Content-addressed 404s are normal
and must not be treated as availability failures.

No fixed latency objective is proposed for CDC completion yet. Payload and
chunk counts vary too much. Compare similar compressed bytes, chunk counts,
colos and concurrency; inspect `cdcRead`, R2 time and admission separately.

## Apply to a Traceway project

To generate an installer for your signed-in Traceway dashboard:

```sh
TRACEWAY_ALERT_RECIPIENT=you@example.net node web/scripts/traceway-alerts.mjs 2295639f-73fa-43d3-a439-23a18b19c51b > /tmp/nimbus-traceway-install.js
```

Open `https://traceway.kclj.io`, sign in, and run the generated file's contents
in the browser developer console. Generation is offline and reads no
credentials. The recipient appears only in the generated local file; keep it
out of version control. The installer uses the dashboard's existing session only against
that origin, checks channel/SLO/rule access before writing, reuses matching
configuration by name, and refuses to overwrite differing existing settings.
It previews all six objectives against the last 24 hours and refuses to create
configuration if any objective matches no events. It then creates one email
channel, six objectives and eight rules, without sending a test message.
A server without SLO support fails before any configuration writes. If a
later request fails, earlier successful creates remain; rerunning reuses them.

The manual equivalent is:

1. Select the Nimbus project in Traceway and choose an existing notification
   channel. Keep optimization messages informational; route critical messages to
   a destination appropriate for incidents.
2. Confirm the installed server supports **span SLOs** and `slo_burn_rate` rules.
   Preview each objective against the last 24 hours before enabling it. Do not
   substitute outer endpoint duration when span SLOs are unavailable.
3. Create the six objectives under **SLOs**, using each `objectives[].body` in
   the JSON file. For authenticated API automation the route is
   `POST /api/slos?projectId=PROJECT_ID`; record each returned id by its `key`.
4. Under **Alerts**, create the eight rules using `rules[].body`. Set the
   channel, resolve each `sloKey` to `config.sloId`, and retain the explicit
   severity and cooldown. The API route is
   `POST /api/notification-rules?projectId=PROJECT_ID`; `channelId` belongs at the
   top level of the request body. Reconcile by name rather than creating
   duplicates on a second application.

The November 1 and November 3 investigations could list rules with the installed CLI, but its
`traceway:read` session returned 401 for channel discovery and 404 for
`/api/slos`. Traceway's agent route allowlist deliberately excludes creating
channels, rules and SLOs even for write credentials. These operations require a
dashboard session. Traceway 2.0.8 added SLOs; the November 3 preflight was against
the older 2.0.7 server. Update the server before applying this plan, then use a
signed-in dashboard session rather than an agent credential. Keep the latency
objectives on gateway child spans. No live configuration has been
changed by preparing these files.

References: [Traceway 2.0.8](https://github.com/tracewayapp/traceway/releases/tag/backend%2Fv2.0.8), [Traceway SLOs](https://docs.tracewayapp.com/learn/slos) and
[alert rules](https://docs.tracewayapp.com/learn/alerts).

## Measure D1 burst mitigation after deployment

Overlapping candidate/configuration fills share completed values through
request-local polling, with a 15-second abandoned-leader lease. Later calls
reload; there is no extra isolate cache TTL. Candidate fill timestamps are
shared with the result and every caller still passes backend admission.
Once store transport recovery marks a request as bypassing the cache, its
metadata reads also bypass coalescing. A ten-second header timeout therefore
starts an independent origin read even if the failed loopback left behind an
unsettled 15-second lease. The lease remains an abandoned-leader backstop for
normal fills, not a delay imposed on the uncached recovery attempt.
A mutation clears its key, so existing waiters and later callers reload. As with
other edge fills, replication and in-flight work can still race a purge.

Timing logs expose `metadataReads.origin` and `metadataReads.coalesced`.
The same counters under `metadataReadsByKind.candidates` and
`metadataReadsByKind.upstreamConfig` separate the two fill types. Compare
those counts per route and version to determine whether same-key bursts are
common enough for coalescing to matter. They count logical fills, not SQL
statements or a global cache hit rate.
The historical 1-in-942 hit count concerned a gateway memo in a different
workload; it is not a measurement of overlapping origin fills. Production benefit
from this coalescer remains unproven. Reconsider keeping it if the new counters
show little useful sharing.
The configuration fill also uses one shared key across different path hashes;
its overlap is not estimated by the historical per-path gateway memo statistic.

Anonymous envelope refills can reuse tagged candidate metadata within its
existing `stale-while-revalidate` window instead of forcing an additional D1
read while the edge refreshes it. The original fill timestamp is preserved.
An envelope built from stale membership is `no-store`, so it cannot renew that
membership's lifetime. Current visibility is still checked in the gateway;
stale empty membership is confirmed before an upstream miss or failure becomes
the answer. Missing/future timestamps and entries outside the permitted reuse
window still reload. Upstream trust configuration remains strictly fresh.
Child spans distinguish `candidate snapshot loopback`, `narinfo body loopback`
and `upstream configuration loopback`. On envelope fills, sampled latency logs
also separate membership (`candidateLoopback`) from body resolution (`store`).
Use these to locate remaining waits before changing required-read deadlines.

An explicit D1 overload pauses speculative and overload-driven primary attempts
for two seconds after the last observed rejection in an isolate. Connection
failures can still fail over promptly. A settled overload failure waits only
within its five-second read retry window; occupied primary capacity still
returns the replica's failure. One primary hedge may be active per isolate.
Starts remain one second apart unless a primary wins within 100 ms, without
retries or observed overload. That fast success admits the next start after
250 ms; slow, failed, losing and overload-driven primary attempts retain the
one-second spacing. The 500 ms initial replica allowance is unchanged.
`nimbus.d1_hedge_wait` records `reason=overload`; compare overload warnings,
primary hedge wins, gateway tails and failed requests together. Reducing primary
load can increase latency for a read whose replica remains slow during cooldown.
`nimbus.d1_hedge.replicaOverloaded` distinguishes overload-driven failover from
other replica failures. An unconstrained read may itself have used the primary,
so an overload result does not establish which database instance was unhealthy.
Upload/write overloads also pause read hedges in the same isolate; this shared
pressure signal is deliberate.
Account-level messages saying the account is generating too much load on D1
are pressure too, and share the same cooldown and retry classification.
`nimbus.d1_hedge` now records `admissionMs`, `hedgeAfterMs` and `primaryMs`,
separating time waiting for admission from the successful database call.

Two consecutive primary losses, failures or responses taking at least 500 ms
within 30 seconds trigger a five-second cooldown per isolate. During cooldown,
a pending replica waits 1.75 seconds before a speculative read becomes eligible.
Explicit overload backoff and active leases still apply.
Check `nimbus.d1_hedge.cooldownMs` and `nimbus.d1_hedge_wait` with
`reason=cooldown`. A faster primary win clears the streak. Failed replica
reads remain eligible for failover under the existing admission limits.

For fresh path lookups, compare `nimbus.candidate_batch.size` (distinct
hashes per query) and `queueMs` (time before dispatch) against `ms` (time
until the winning result). Use only `sampled=true` for the random 5% sample.
Slow and failed batches are also logged outside that sample. Each isolate
collects up to 32 hashes. Group by `windowMs` to compare the 1 ms idle
window, 3 ms after another arrival within 12 ms, and 5 ms when a batch
has actually shared a query within 25 ms. Arrival never extends an open
window. A size of one means no savings. Count
`nimbus.candidate_batch_fallback` separately for stalled groups and check
hedges and retries before estimating actual D1 statement volume. After 2.2 s,
a stalled group can spend one retry on a shared replica rescue if D1 pressure
allows. The group reports one outcome with `source` and `readRetries`.
When `timedOut` is true, `source` identifies the preserved failure or
`timeout` if neither attempt returned an error.
For sampled groups, `nimbus.candidate_batch_follower.pickupMs` measures the
delay between publication and each follower observing the result.

Slow cache-row lookups also emit `nimbus.cache_lookup` after 500 ms, with the
cache name, elapsed time, result (`found`, `missing`, `error`) and whether this
caller ran the loader (`loaded`) or waited for a shared result. Correlate these
with D1 spans and hedge events: a Nov 18 lookup spent 7.1 seconds in D1 despite
0.39 ms of SQL, and both attempts were served by the primary. A hit after a randomized
20–25 seconds can start one background refresh. Track
`nimbus.cache_refresh` by cache and result. When the caller supplies a backend
admission check, the refresh charges the triggering client. An
`admission_failed` result means the refresh stopped before D1. A failed
refresh leaves the original
30-second expiry intact. A discarded refresh lost a race with expiry,
invalidation or replacement and cannot restore the old visibility.

On anonymous single-holder path hits, a cold gateway can reuse the
`/_visibility/:id` projection through CachedStore. The primary supplies
only id, name and public status. Its timestamp precedes the query. The
edge caches it for 20 seconds and the gateway rejects ages outside
[0, 30 seconds), even if a purge was missed. Local edits bypass sharing for the edited cache
for 30 seconds. A 250 ms deadline covers both headers and body. If the
projection stalls, the gateway falls back to its replica-backed lookup.
It remembers deleted holders for five seconds and preserves denials when
confirming membership. Track `nimbus.visibility` by edge status and acceptance
using `sampled=true` for the random sample. Check errors separately.

Compare `nimbus.upload_pressure` against upload admission waits, 503s,
and slow gateway reads. Two upload writes separated by a gap of 0 to under 2 seconds with at
least 500 ms outside SQL reduce new admissions from eight to four
per isolate for one second after the latest slow write. D1 overload
also applies this cap. Admitted uploads retain their reservations.
Background GC inserts a 250 ms pause between work units after two
similarly slow round trips within three seconds. A pause that would exceed
the slice yields with a `pressure` budget. GC phase totals
include `wallMs` for completed calls and `pressureWaitMs` within
`waitMs`. These are cumulative within a slice. Wall time outside SQL
includes transport and scheduling, so it cannot identify queueing alone.

A controlled timer fixture compared six concurrent 2.5-second replica reads
with 31 ms primary reads. The old policy's median and last completion were
2,500/2,500 ms; the adaptive policy's were 1,156/1,781 ms. Both kept one active
primary. The candidate issued six primary queries instead of two (12 total
queries instead of eight): the latency improvement trades extra read load for
faster recovery. These are simulated results, not a production speedup.
A native Worker test exercises six independent HTTP contexts and drains the
losing reads. After deployment, compare actual gateway header percentiles,
hedge admission time, primary wins, D1 overloads and failures together. The
250/100 ms values are bounded starting policies, not measured production optima.

Queue-overload retries back off by 250/500/1000 ms plus up to an equal amount
of jitter. Other transient failures retain 40/80/160 ms plus jitter. Replica
and primary SELECTs share at most two **additional** attempts within five
seconds; their initial statements are not limited, so a multi-query config read
can still complete. The losing read cannot schedule more retries after a winner
returns. The window bounds retry scheduling, not D1 execution: a binding call
already in flight is not cancelled, and a successful result can arrive later.
Uncached loopback recovery still starts an independent logical read.

`D1_ERROR: internal error; reference = ...` is recoverable only inside that
SELECT-only scope. Unsafe writes, including hold releases, remain single-attempt.
Both download-touch statements are also single-attempt: their best-effort work
must not add a retry burst when reads are already under pressure.
Retention loopbacks have a separate one-second header deadline and never
recover a failed loopback with another origin read. A failed touch backs off
all touch keys in that isolate for five seconds; explicit D1 overload also
defers touch work in both the gateway and origin. Pure metadata loopbacks
(`/_meta`, `/_upstream_config`, `/_manifest`) have a three-second header
deadline; combined anonymous narinfo envelopes have eight seconds, allowing
a five-second upstream probe plus metadata work. Other required reads retain
ten seconds. Each timeout still makes at most one independent origin recovery
with normal admission, and only that request's recovery path bypasses caching.
Known isolate-local D1 overload retains the ten-second bound. If pressure
appears during a shorter wait, the call waits on its original I/O until that
same ten-second bound rather than starting another read during the burst.
These are tunable starting bounds: Nov 18's matched metadata p99 was about
1.3 seconds, while one stalled combined loopback consumed ten seconds before
useful recovery began. Compare `nimbus.store_transport.timeoutMs`, recovery
counts, D1 pressure and foreground header tails after changing them. Body
guards and range recovery are unchanged. The internal touch request
stamps a deadline that is checked before the probe and again before UPDATE,
together with cancellation and overload: a delayed/abandoned probe must not
start a late primary write, even if the RPC ignores abort. Already-issued D1
operations still cannot be cancelled.
`nimbus.store_transport` labels skipped best-effort recovery with
`recovery=skipped`; `nimbus.retention_touch` records the start of a shared
backoff, not every skipped download. The one- and five-second values are
starting policies, not measured optima. Retention remains best-effort: a
deferred access may only be recorded by a later successful download.
`nimbus.d1_retry` records the scheduled next `attempt`, `delayMs`, error and
shared `readRetries` reservations. `nimbus.d1_hedge.readRetries` reports that
same budget use. A scheduled retry may be suppressed if another attempt wins;
use D1 statement counters and spans to count executed work.

The CLI shares upload concurrency and pressure feedback across its requests,
including chunks and retries: eight requests maximum, halved toward one after
429/503 responses, with a shared cooldown and gradual recovery. A failed
preflight also pauses uploads. This is per client, while the Worker cooldown is
per isolate; neither is a database-wide admission limit. The maintainer CI sets
two path-upload jobs separately from Nix's build-job count. Compare completion
throughput, narinfo failures, queue-overload events and retry counts together;
the initial limits and delays are tunable starting values.

## Compare upload concurrency without deduplication bias

Upload diagnostics are independent of retained trace sampling:

- `nimbus.upload_admission` records every refusal and successful waits of at
  least one second. It includes the requested reservation, wait limit, and
  memory state before and after waiting. `kind` distinguishes path, chunk and
  completion admission.
- `nimbus.upload_chunk` distinguishes CDC R2 `get` (including retries) from
  compressed `body` reads. Operations taking at least one second emit a final
  record; a pending operation emits at five seconds and every fifteen seconds
  afterward. Failures, missing objects and invalid bodies also emit a record.
  Intentional read-ahead cancellation is labelled `cancelled`.
- Body records include cumulative compressed `bytes`, `expectedBytes` and
  `idleMs` since the last successful source read, alongside the NAR hash and
  zero-based chunk index. Progress measures storage reads, not client transfer.
- Every record includes a process-local `memory.isolate` identifier so
  contention can be correlated across requests sharing the budget. Reserved
  bytes, active reservations and live queued callers describe admission, not
  measured heap usage. `prefetchBytes` and `prefetchActive` are the speculative
  subset; they stop counting a buffer once the foreground consumer takes it.

For a slow completion, correlate its trace and chunk indices, then compare
admission failures with the same isolate identifier. A slow body that keeps
advancing bytes differs from an idle read; a long `get` precedes body transfer.
Per-operation durations, `cdcRead` and R2 totals can overlap and must not be
summed into request wall time. The diagnostics do not change memory limits,
admission waits, read-ahead, client concurrency or storage timeouts.

Do not push the same closure twice to the same instance and interpret the
second, deduplicated push as a concurrency improvement. Different cache names
also share global NAR/chunk storage and are not independent benchmark targets.

Use two isolated staging stacks with fresh, separate D1 and R2 state, the same
Worker version, configuration and placement, and the same client/closure:

```sh
nimbus push staging-jobs2:bench --jobs 2 --ignore-upstream-cache-filter /nix/store/STORE-PATH
nimbus push staging-jobs5:bench --jobs 5 --ignore-upstream-cache-filter /nix/store/STORE-PATH
```

The two server aliases must be configured in the CLI before running. Provision
and reset only disposable staging resources, outside this procedure. Alternate
run order with equivalent fresh state for multiple trials. Record total push
wall time as well as per-completion headers, compressed bytes/chunks, D1 retry
and hedge outcomes, R2 time, admission waits and `upload.prefetchedChunks`.
The default stays at five jobs until those measurements show a useful tradeoff.

## Correlating cold reads and interrupted downloads

A `store loopback headers` span records `nimbus.store_request_id` and the
returned status. Requests that take at least 500 ms emit `nimbus.store_headers`
with that `requestId`, header time, edge cache status and age. The matching
`nimbus.store` entry log carries the same ID when CachedStore executes. This
connects gateway wait time to origin entry even when an inner trace was not
retained; an edge hit has no store invocation. IDs travel in an internal header
and do not change the cache URL or cache policy. Transport failures retain
`nimbus.store_transport` diagnostics and one uncached recovery attempt for
pipeline-generated 502/520 responses; origin admission refusals remain intact.

Download body errors include range headers, observed request-abort state and
its reason alongside byte/read progress. Explicit downstream cancellations emit
`nimbus.body.cancel`. Store chunk-pump events carry request-abort context and the
actual chunk source. Workers Caching strips Range before calling CachedStore,
so the gateway body event is the useful range record. A network disconnect
without an observed abort remains unexplained; do not infer that storage or
the client caused it, or restart an already-delivered compressed byte stream.

Traceway's non-stream impact score includes successful requests that exceed
its Apdex latency bound. Its volume-based explanation must describe these as
slow or failing requests, rather than HTTP errors. Use request-list HTTP status
statistics and gateway header timings to distinguish latency from availability.

## Large-NAR resumes and refusal diagnostics

The gateway handles single byte ranges for known-length NARs larger than the
assembled cacheable-object limit. It authorizes the cache/holder first, reads
only the intersecting compressed R2 chunks, and returns a no-store 206 with the
exact Content-Range and Content-Length. CachedStore keeps its full-200 contract;
cacheable responses continue through Workers Caching. Unsupported/multipart,
If-Range and unknown-length requests retain the full-response path. See
[Cloudflare's range behavior](https://developers.cloudflare.com/cache/reference/range-requests/)
and the [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/).

Ranged streams reuse the existing batched body watchdog. `nimbus.range` records
completion/error, requested start/end, total size, completed compressed bytes
and request-abort state. These observations diagnose resumptions; they do not
explain the original November 16 disconnect.

`nimbus.upstream_refusal` distinguishes probe-budget refusal, unexpected upstream
status, invalid narinfo, signature rejection, network/timeout, circuit cooldown,
signing and lookup errors. Group by `layer` and `requestId` within a request.
Count `scope=outcome` for failed root lookups and `scope=probe` for individual
upstream failures. A later upstream can still succeed after a failed probe.
Store IDs match `nimbus.store`. Upstream IDs and status codes are fields. URLs,
credentials and personal identifiers are omitted. Refusal and cache policy are
unchanged.

For sampled root narinfo requests, group `nimbus.latency` by `edge`,
`narinfo.edge`, `narinfo.mode`, `narinfo.source` and `narinfo.path` (on root 404
misses the top-level `edge` is `NONE` while `narinfo.edge` retains the discarded
upstream or envelope cache status). Mode reflects the presence
of credentials. Compare `ageSec` on the selected response with `envelopeAgeSec`
and `bodyAgeSec` from the combined lookup when available. A standalone result
with envelope ages means the gateway discarded the combined body. These fields
appear only in JSON logs.

## Completion-prefetch experiment

A candidate that admitted the leading chunk before starting speculative work
was compared with the existing completion pipeline in four alternating Node
runs. The fixture used 24 x 64 KiB identity-compressed chunks, immediate R2
headers and an 8 ms body delay; it exercised chunk verification and publication.
Median completion times were 217.7 ms existing and 228.6 ms candidate
(5.0% slower). This small simulated fixture cannot predict the 776 MB production
case, but it did not justify added coordination. The existing upload pipeline,
memory budget and verification requirements are retained. Further upload
optimization needs a native/staging comparison with representative payloads.
