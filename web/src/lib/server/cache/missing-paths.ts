import { upstreamRefusal } from './upstream-refusal';
// POST /_api/v1/get-missing-paths, ported from the Rust worker and extended
// with upstream filtering: paths already fetchable from an enabled upstream
// binary cache are not reported as missing, so clients never push them here.
// Verdicts are cached in upstream_check (absent = rechecked daily; present =
// lazily re-probed after the upstream's TTL, since upstreams like cachix GC).
//
// Upstreams live in the instance-level registry (the `upstream` table):
// trust — URL, public key, TTL — is admin-managed and unique per URL, so a
// same-URL/different-key conflict is unrepresentable. Caches subscribe with
// a per-cache mode (cache_upstream), inheriting the registry default when no
// override row exists; enforced entries participate at least as redirect.
//
// An upstream may carry a public key; when it does, an entry only counts as
// present if its narinfo carries a valid signature from that key.

import { measure } from './latency';
import { withSpan } from './tracing';
import { AsyncMemo } from './async-memo';
import { ReadCoalescer } from './read-coalescer';
import { hedgedReplicaRead } from './read-hedge';
import { UpstreamCooldown } from './upstream-cooldown';
import { parseNarInfo, parsedNarInfoSignatureValid, type ParsedNarInfo } from '../attic/narinfo';
import { dbAll, dbBatch, readSession, runBatched } from './db';
import { recordGuard } from './metrics';
import { mapConcurrent, readAll, sleep, withinMs, type ExecutionContext } from './platform';
import { TtlMemo } from './ttl-memo';
import { AdmissionError, requireBackendReadBudget, takeBudget, takeBudgetUnits } from './admission';
import type { D1PreparedStatement } from '@cloudflare/workers-types';
import { validateUpstreamUrl } from './upstream-url';
import { internalJson, internalRequest, remainingFreshMs } from './metadata';
import { readStoreMetadata, STORE_METADATA_HEADER_TIMEOUT_MS } from './store-transport';

type Env = App.Platform['env'];
type D1 = Env['ATTIC_DB'];

/** One resolved (registry × subscription) upstream, as the read/filter paths
 * consume it. */
export interface Upstream {
	/** Registry row id — the key verdicts are recorded under. */
	id: number;
	url: string;
	/** Nix public key (`name:base64`); non-null enforces signature checks. */
	publicKey: string | null;
	/** Seconds a "present" verdict (and its edge-cached passthrough) lives
	 * before the CDN/lazy re-probe; null = DEFAULT_UPSTREAM_TTL_SECS. Give
	 * stable archives (cache.nixos.org never GCs) a long TTL and volatile
	 * sources (cachix GCs) a short one. Query order is the registry's
	 * admin-controlled `position`, not the TTL. */
	ttl: number | null;
	/** persist = pull-through: ingest hit paths into the cache instead of
	 * serving redirects/passthroughs forever. */
	mode: 'redirect' | 'persist';
	/** Resolution of `mode`: the cache a pull-through hit lands in (the
	 * serving cache, or for the root proxy the first cache — by priority —
	 * whose subscription is persist). */
	persistInto: string | null;
	/** Ships in Nix's default config (e.g. cache.nixos.org); omitted from
	 * generated nix.conf snippets. */
	nixDefault: boolean;
}

export const DEFAULT_UPSTREAM_TTL_SECS = 7 * 24 * 60 * 60;

export function upstreamTtlSecs(upstream: Upstream): number {
	return upstream.ttl ?? DEFAULT_UPSTREAM_TTL_SECS;
}

// upstream_check.present values. UNPERSISTABLE marks entries a persist-mode
// upstream has but server-side pull-through cannot ingest (xz, oversized):
// the read path still serves/redirects them, but push filtering reports them
// missing so the next client push stores them natively instead of relying on
// an ingestion that will never happen.
export const VERDICT_ABSENT = 0;
export const VERDICT_PRESENT = 1;
export const VERDICT_UNPERSISTABLE = 2;
export type Verdict = typeof VERDICT_ABSENT | typeof VERDICT_PRESENT | typeof VERDICT_UNPERSISTABLE;

/** In-memory caps shared with pullthrough.ts: both the compressed download
 * and the decompressed NAR are buffered (zstd decompression is buffer-only,
 * and its WASM heap holds source + destination at once) inside the isolate's
 * 128 MB, alongside the pipeline's chunk buffers. Sized so the worst case
 * includes the compressed file, raw NAR, chunker, and retained WASM heap. */
export const PERSIST_MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const PERSIST_MAX_NAR_BYTES = 16 * 1024 * 1024;

/** Whether pull-through can ingest this narinfo's NAR server-side (see
 * pullthrough.ts): decompressible compression and within the memory caps. */
export function persistIngestible(parsed: ParsedNarInfo | null): boolean {
	if (!parsed?.url) return false;
	const compression = parsed.compression ?? (parsed.url.endsWith('.nar') ? 'none' : null);
	if (compression !== 'zstd' && compression !== 'none') return false;
	if (parsed.narSize > PERSIST_MAX_NAR_BYTES) return false;
	const fileCap = compression === 'none' ? PERSIST_MAX_NAR_BYTES : PERSIST_MAX_COMPRESSED_BYTES;
	return parsed.fileSize == null || parsed.fileSize <= fileCap;
}

/** Which verdicts let push filtering skip the path: a persist upstream only
 * covers what it can actually ingest; a redirect upstream covers anything it
 * serves. Verdicts are shared per upstream URL across caches and probe kinds,
 * so a PRESENT recorded by a redirect-mode HEAD (no ingestibility knowledge)
 * can transiently let a persist-mode filter skip an unpersistable path; the
 * read path and ingest actively correct such rows to UNPERSISTABLE on first
 * contact with the body, so the window is one read, not one TTL. */
function filtersPath(upstream: Upstream, verdict: Verdict): boolean {
	return (
		verdict === VERDICT_PRESENT ||
		(verdict === VERDICT_UNPERSISTABLE && upstream.mode !== 'persist')
	);
}

/** Hashes per lookup statement, bound as one JSON array (json_each) rather
 * than one parameter each: D1 caps bound parameters at 100 per statement and
 * queries at 1000 per invocation, so a 50k-path preflight would otherwise
 * need ~500 statements per lookup. 2000 hashes are ~70 KB of JSON, far under
 * D1's 2 MB value limit. */
const HASHES_PER_STATEMENT = 2000;
/** Max live upstream narinfo probes per request (Workers subrequest budget). */
const MAX_UPSTREAM_PROBES = 250;

// Upstream probes run inline on the serve path (narinfo miss, NAR-404
// redirect, get-missing-paths filtering); a black-holed upstream must not
// pin the request for the platform's full fetch timeout. Narinfo-sized
// responses arrive well within this.
const PROBE_TIMEOUT_MS = 5_000;

/** fetch with the probe timeout always attached — probe sites must not
 * reintroduce an unbounded hang by forgetting the signal. */
const probeFetch = (url: string, init: RequestInit = {}) =>
	measure('upstream', () =>
		fetch(url, {
			...init,
			signal: init.signal
				? AbortSignal.any([init.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
				: AbortSignal.timeout(PROBE_TIMEOUT_MS)
		})
	);
const PROBE_CONCURRENCY = 10;
/** Wall-clock budget for live probes in one preflight. Paths still unknown
 * when it runs out are deferred (reported missing, flagged for re-query),
 * never silently treated as absent from every upstream. */
const PREFLIGHT_PROBE_BUDGET_MS = 10_000;
const ABSENT_RECHECK_MS = 24 * 60 * 60 * 1000;

export async function findExistingPaths(
	db: D1,
	cacheName: string,
	hashes: string[]
): Promise<Set<string>> {
	const existing = new Set<string>();
	if (hashes.length === 0) return existing;
	const stmts: D1PreparedStatement[] = [];
	for (let i = 0; i < hashes.length; i += HASHES_PER_STATEMENT) {
		const batch = hashes.slice(i, i + HASHES_PER_STATEMENT);
		stmts.push(
			db
				.prepare(
					'SELECT o.store_path_hash FROM object o ' +
						'INNER JOIN cache c ON o.cache_id = c.id ' +
						'INNER JOIN nar n ON o.nar_id = n.id ' +
						"WHERE c.name = ?1 AND c.deleted_at IS NULL AND n.state = 'V' " +
						'AND o.store_path_hash IN (SELECT value FROM json_each(?2))'
				)
				.bind(cacheName, JSON.stringify(batch))
		);
	}
	for (const result of await dbBatch<{ store_path_hash: string }>(db, stmts)) {
		for (const row of result.results) existing.add(row.store_path_hash);
	}
	return existing;
}

/** Cached verdicts for every upstream in one batch. Combining upstream ids
 * in each hash window avoids repeating its JSON and one D1 call per upstream;
 * the (upstream_id, store_path_hash) primary key still bounds every lookup. */
async function cachedVerdicts(
	db: D1,
	upstreams: Upstream[],
	hashes: string[]
): Promise<Map<number, Map<string, Verdict>>> {
	const verdicts = new Map<number, Map<string, Verdict>>();
	if (upstreams.length === 0 || hashes.length === 0) return verdicts;
	const ids = JSON.stringify(upstreams.map((u) => u.id));
	const stmts: D1PreparedStatement[] = [];
	for (let i = 0; i < hashes.length; i += HASHES_PER_STATEMENT) {
		const batch = hashes.slice(i, i + HASHES_PER_STATEMENT);
		stmts.push(
			db
				.prepare(
					'SELECT upstream_id, store_path_hash, present, checked_at FROM upstream_check ' +
						'WHERE upstream_id IN (SELECT value FROM json_each(?1)) ' +
						'AND store_path_hash IN (SELECT value FROM json_each(?2))'
				)
				.bind(ids, JSON.stringify(batch))
		);
	}
	type Row = VerdictRow & { store_path_hash: string };
	const rows = (await dbBatch<Row>(db, stmts)).flatMap((r) => r.results);
	for (const row of freshRows(rows, upstreams)) {
		let entries = verdicts.get(row.upstream_id);
		if (!entries) verdicts.set(row.upstream_id, (entries = new Map()));
		entries.set(row.store_path_hash, row.present as Verdict);
	}
	return verdicts;
}

/**
 * Cached verdicts for ONE hash across many upstreams in a single query:
 * upstream id -> present. The read paths resolve one hash against the whole
 * upstream list, so this replaces a round-trip per upstream.
 */
async function cachedVerdictsAcrossUpstreams(
	db: D1,
	upstreams: Upstream[],
	hash: string
): Promise<Map<number, Verdict>> {
	const verdicts = new Map<number, Verdict>();
	if (upstreams.length === 0) return verdicts;
	const placeholders = upstreams.map((_, i) => `?${i + 2}`).join(', ');
	const { results } = await dbAll<VerdictRow>(
		db
			.prepare(
				'SELECT upstream_id, present, checked_at FROM upstream_check ' +
					`WHERE store_path_hash = ?1 AND upstream_id IN (${placeholders})`
			)
			.bind(hash, ...upstreams.map((u) => u.id))
	);
	return freshVerdicts(results, upstreams);
}

/** Verdicts prune probes; live responses still decide availability and trust.
 * A slow replica must not serialize a fast upstream behind seconds of D1
 * wait. Let the read finish in this request's background context, while the
 * existing probe budgets and upstream cooldown continue to bound fallback.
 * Batch preflights keep their awaited verdict reads and write behavior. */
async function serveVerdicts(
	db: D1,
	upstreams: Upstream[],
	hash: string,
	ctx: ExecutionContext | undefined
): Promise<Map<number, Verdict>> {
	if (upstreams.length === 0) return new Map();
	if (!ctx) return cachedVerdictsAcrossUpstreams(db, upstreams, hash);
	const lookup = withSpan(ctx, 'upstream verdict lookup', () =>
		cachedVerdictsAcrossUpstreams(db, upstreams, hash)
	).catch(() => null);
	const verdicts = await measure('verdicts', () => withinMs(lookup, 250));
	if (verdicts) return verdicts;
	const reason = verdicts === null ? 'error' : 'timeout';
	if (reason === 'timeout') ctx.waitUntil(lookup);
	console.log(JSON.stringify({ event: 'nimbus.verdict_fallback', reason }));
	return new Map();
}

type VerdictRow = { upstream_id: number; present: number; checked_at: string };

/** The rows still fresh for one of `upstreams`. Compares RFC3339 timestamps
 * lexically when formatted with 'T' (all production writes), falling back to
 * Date.parse for legacy SQLite `datetime()` strings. */
function freshRows<R extends VerdictRow>(rows: R[], upstreams: Upstream[]): R[] {
	const now = Date.now();
	const absentCutoffMs = now - ABSENT_RECHECK_MS;
	const absentCutoffIso = new Date(absentCutoffMs).toISOString();
	const cutoffById = new Map(
		upstreams.map((u) => {
			const ms = now - upstreamTtlSecs(u) * 1000;
			return [u.id, { ms, iso: new Date(ms).toISOString() }] as const;
		})
	);
	return rows.filter((row) => {
		const cutoff = cutoffById.get(row.upstream_id);
		if (!cutoff) return false;
		const isIso = row.checked_at.includes('T');
		if (row.present === VERDICT_ABSENT) {
			return isIso
				? row.checked_at >= absentCutoffIso
				: Date.parse(row.checked_at) >= absentCutoffMs;
		}
		return isIso ? row.checked_at >= cutoff.iso : Date.parse(row.checked_at) >= cutoff.ms;
	});
}

/** The rows' verdicts that are still fresh for one of `upstreams`, by id. */
function freshVerdicts(rows: VerdictRow[], upstreams: Upstream[]): Map<number, Verdict> {
	return new Map(
		freshRows(rows, upstreams).map((row) => [row.upstream_id, row.present as Verdict])
	);
}

/** Batched, awaited verdict writes — for batch and background paths
 * (filterUpstreamPaths, pull-through ingestion). Serve paths record through
 * the deferred, coalesced recordVerdictDeferred instead. */
export async function recordVerdicts(
	db: D1,
	upstreamId: number,
	verdicts: { hash: string; verdict: Verdict }[],
	env?: Env
): Promise<void> {
	if (verdicts.length === 0) return;
	// Batch writes are charged per 50 rows, not per row: these come from
	// authenticated push preflights (and GC), where each PRESENT verdict
	// saves a live upstream fetch on every later preflight and cold read.
	// Silently dropping most of a batch — what a per-row charge at the
	// read-path rate did — re-created the amplification the table prevents.
	// The read path's single-row deferred writes keep their own per-row and
	// absent-verdict budgets (recordVerdictDeferred).
	if (
		env &&
		!(await takeBudgetUnits(env.VERDICT_WRITE_LIMITER, 'verdict', Math.ceil(verdicts.length / 50)))
	) {
		recordGuard(env, 'verdict');
		console.warn(`upstream_check: verdict budget refused ${verdicts.length} rows`);
		return;
	}
	const stmts = verdictStmts(db, upstreamId, verdicts, new Date().toISOString());
	await runBatched(db, stmts);
}

function verdictStmts(
	db: D1,
	upstreamId: number,
	verdicts: { hash: string; verdict: Verdict }[],
	now: string
): D1PreparedStatement[] {
	const ROWS_PER_STMT = 500;
	const stmts: D1PreparedStatement[] = [];
	for (let i = 0; i < verdicts.length; i += ROWS_PER_STMT) {
		const batch = verdicts.slice(i, i + ROWS_PER_STMT).map((v) => ({ h: v.hash, v: v.verdict }));
		stmts.push(
			db
				.prepare(
					// Upsert, not INSERT OR REPLACE: REPLACE deletes and reinserts, so
					// a re-probe rewrote the PK autoindex and idx_upstream_check_hash
					// too; neither updated column is indexed, so this touches the
					// table row alone.
					'INSERT INTO upstream_check (upstream_id, store_path_hash, present, checked_at) ' +
						"SELECT ?1, json_extract(j.value, '$.h'), CAST(json_extract(j.value, '$.v') AS INTEGER), ?2 " +
						'FROM json_each(?3) j WHERE true ' +
						'ON CONFLICT (upstream_id, store_path_hash) DO UPDATE SET ' +
						'present = excluded.present, checked_at = excluded.checked_at'
				)
				.bind(upstreamId, now, JSON.stringify(batch))
		);
	}
	return stmts;
}

// Coalescing for the single-row verdict writes on the read paths below. Each
// is an upsert — a primary write-txn — and used to be awaited
// inline before the response, so a cold mass query (e.g. right after a
// registry edit or keypair rotation purged the passthrough edge entries)
// fired one blocking primary write per path per upstream: the same
// write-storm family as the 2026-07-08 prefetch incident. The memo skips
// re-recording an unchanged verdict within the window, and the write itself
// rides waitUntil so the response never waits on the primary. Verdicts are a
// probe cache, so a write lost to a cancelled invocation just means one
// re-probe. filterUpstreamPaths keeps its own batched, awaited writes: one
// batch per get-missing-paths call, off the serve path.
const VERDICT_WRITE_COALESCE_MS = 60_000;
const VERDICT_WRITE_MEMO_MAX_ENTRIES = 20_000;
const recentVerdictWrites = new TtlMemo<Verdict>(
	VERDICT_WRITE_COALESCE_MS,
	VERDICT_WRITE_MEMO_MAX_ENTRIES
);

// --- read-path abuse guards -------------------------------------------------
// Every per-hash defense (edge-cached 404s, the verdict cache, the memos) is
// keyed by the hash, so a distinct-hash flood bypasses them all: each miss
// would fan out to live upstream fetches and an absent-verdict primary write.
// HTTP batch callers use the same budgets; trusted nightly GC can omit them.

/** Omitted for tests and trusted scheduled work. */
export interface ProbeGuard {
	env: Env;
	/** Client IP keying the probe budget; null degrades to a shared key. */
	ip: string | null;
}

/** Distinguishes "budget refused" from a genuine miss, so callers emit an
 *  uncacheable 503 instead of poisoning the shared edge cache (narinfo) or
 *  the redirect memo (NARs) with false negatives that would outlive the
 *  refusal. */
export const PROBE_REFUSED = Symbol('upstream probe budget refused');
export const UPSTREAM_UNAVAILABLE = Symbol('upstream unavailable');
/** A probe that yielded no verdict: not a miss, must never be cached as one. */
export type UpstreamUncertain = typeof PROBE_REFUSED | typeof UPSTREAM_UNAVAILABLE;
export const isUncertain = (value: unknown): value is UpstreamUncertain =>
	value === PROBE_REFUSED || value === UPSTREAM_UNAVAILABLE;

/** Charge each outbound fetch against both per-IP and colo-wide budgets. */
async function takeProbeBudget(guard: ProbeGuard | undefined): Promise<boolean> {
	if (!guard) return true;
	const perIp = await takeBudget(
		guard.env.UPSTREAM_PROBE_LIMITER,
		`probe:${guard.ip ?? 'unknown'}`
	);
	if (!perIp) {
		recordGuard(guard.env, 'probe');
		return false;
	}
	const global = await takeBudget(guard.env.UPSTREAM_GLOBAL_LIMITER, 'probe');
	if (!global) recordGuard(guard.env, 'probe');
	return global;
}

async function takeVerdictBudget(env: Env, verdict: Verdict): Promise<boolean> {
	if (!(await takeBudget(env.VERDICT_WRITE_LIMITER, 'verdict'))) return false;
	return verdict !== VERDICT_ABSENT || (await takeAbsentVerdictBudget(env));
}

/**
 * Colo-wide budget for absent-verdict writes from the read path. An absent
 * row only saves a future re-probe, while unbounded absent writes are how a
 * distinct-hash flood reaches the D1 primary and permanently bloats
 * upstream_check — so this fails closed (the write is optional cache-fill).
 */
async function takeAbsentVerdictBudget(env: Env): Promise<boolean> {
	if (!env.ABSENT_VERDICT_LIMITER) return true;
	try {
		const { success } = await env.ABSENT_VERDICT_LIMITER.limit({ key: 'absent-verdict' });
		if (!success) recordGuard(env, 'verdict');
		return success;
	} catch {
		return false;
	}
}

// Cross-request batching for the deferred writes: the per-key coalescing
// above cannot help a mass-query burst (its keys are all distinct), and one
// single-row write-txn per cold path is what queued the primary into
// "requests queued for too long" (2026-08-22). Only shared *data* crosses
// requests here — the flusher's delay and writes stay in its own request's
// context, since waiting on another request's promise is the 1101 trap
// (platform.ts, Semaphore). Rows stranded by a cancelled flusher ride the
// next enqueue's flush, or at worst are re-probed. Verdict-specific on
// purpose: a second deferred-write consumer is the trigger for extracting
// this into db.ts, not before.
const VERDICT_FLUSH_DELAY_MS = 250;
// Early-flush threshold: bounds the buffer (the only module-global that
// would otherwise grow with a burst) and keeps any one flush a modest txn.
const VERDICT_FLUSH_MAX_ROWS = 500;
const pendingVerdicts = new Map<number, Map<string, Verdict>>();
let pendingVerdictRows = 0;
let verdictFlushArmed = false;

async function flushPendingVerdicts(db: D1): Promise<void> {
	const now = new Date().toISOString();
	const stmts = [...pendingVerdicts].flatMap(([upstreamId, rows]) =>
		verdictStmts(
			db,
			upstreamId,
			Array.from(rows, ([hash, verdict]) => ({ hash, verdict })),
			now
		)
	);
	pendingVerdicts.clear();
	pendingVerdictRows = 0;
	await runBatched(db, stmts);
}

function recordVerdictDeferred(
	db: D1,
	ctx: ExecutionContext | undefined,
	upstreamId: number,
	hash: string,
	verdict: Verdict,
	env?: Env
): void {
	// Attacker-shaped keys (arbitrarily deep fake nar paths) must not become
	// permanent rows; legit keys stay well under this (a 32-char hash, or
	// nar/<hash>/sha256:<hex>.nar).
	if (hash.length > 256) return;
	const key = `${upstreamId}:${hash}`;
	if (recentVerdictWrites.get(key) === verdict) return;
	recentVerdictWrites.set(key, verdict);
	const write = (async () => {
		if (env && !(await takeVerdictBudget(env, verdict))) {
			// Undo the coalesce marker so an organic miss can record once the
			// budget window rolls.
			recentVerdictWrites.delete(key);
			return;
		}
		const bucket = pendingVerdicts.get(upstreamId) ?? new Map<string, Verdict>();
		pendingVerdicts.set(upstreamId, bucket);
		if (!bucket.has(hash)) pendingVerdictRows++;
		bucket.set(hash, verdict);
		if (pendingVerdictRows >= VERDICT_FLUSH_MAX_ROWS) {
			await flushPendingVerdicts(db);
			return;
		}
		// One armed flusher per window; later enqueues ride its flush instead
		// of each holding their invocation open on a redundant timer.
		if (verdictFlushArmed) return;
		verdictFlushArmed = true;
		try {
			await sleep(VERDICT_FLUSH_DELAY_MS);
		} finally {
			verdictFlushArmed = false;
		}
		await flushPendingVerdicts(db);
	})().catch(() => {});
	ctx?.waitUntil(write);
}

function headVerdict(res: Response): Verdict | null {
	return res.status === 200 ? VERDICT_PRESENT : res.status === 404 ? VERDICT_ABSENT : null;
}

/**
 * Verdict for a fetched narinfo body: mis-signed entries count as absent
 * (rechecked on the daily absent cadence, so a later re-signing is picked
 * up), and for a persist-mode upstream the body is checked for server-side
 * ingestibility, so push filtering can distinguish "the upstream covers
 * this" from "present but only reachable by redirect".
 */
export async function classifyNarinfo(upstream: Upstream, text: string): Promise<Verdict> {
	const parsed = parseNarInfo(text);
	if (upstream.publicKey && !(await parsedNarInfoSignatureValid(parsed, upstream.publicKey))) {
		return VERDICT_ABSENT;
	}
	if (upstream.mode === 'persist' && !persistIngestible(parsed)) {
		return VERDICT_UNPERSISTABLE;
	}
	return VERDICT_PRESENT;
}

/**
 * Live existence probe for one narinfo (or, with a `nar:` pseudo-hash, one
 * NAR file). Returns a Verdict, or null on transient trouble. Keyed and
 * persist-mode upstreams need the body (signature / ingestibility); plain
 * redirect probes stay HEADs.
 */
const upstreamHealth = new UpstreamCooldown();
const healthKey = (u: Upstream) => `${u.id}:${u.url}:${u.publicKey ?? ''}`;

export async function probeUpstream(
	upstream: Upstream,
	hash: string,
	signal?: AbortSignal
): Promise<Verdict | null> {
	try {
		return await upstreamHealth.run(
			healthKey(upstream),
			async () => {
				if (hash.startsWith('nar:')) {
					const res = await probeFetch(`${upstream.url}/${hash.slice('nar:'.length)}`, {
						method: 'HEAD',
						signal
					});
					return headVerdict(res);
				}
				const url = `${upstream.url}/${hash}.narinfo`;
				if (!upstream.publicKey && upstream.mode !== 'persist') {
					const res = await probeFetch(url, { method: 'HEAD', signal });
					return headVerdict(res);
				}
				const res = await probeFetch(url, { signal });
				if (res.status !== 200) await res.body?.cancel();
				if (res.status === 404) return VERDICT_ABSENT;
				if (res.status !== 200) return null;
				return await classifyNarinfo(upstream, await readNarinfo(res));
			},
			null,
			() => signal?.aborted ?? false
		);
	} catch {
		return null;
	}
}

async function readNarinfo(response: Response): Promise<string> {
	if (!response.body) return '';
	const body = await readAll(response.body, 1024 * 1024);
	if (!body) throw new Error('Upstream narinfo exceeds size limit');
	return new TextDecoder().decode(body);
}

/**
 * Filter out hashes that exist in any configured upstream. Probes are capped
 * per request and by the caller's probe budget; anything over either cap is
 * conservatively treated as missing
 * (worst case the client pushes a path we could have skipped).
 *
 * mode=persist upstreams only filter paths that server-side pull-through can
 * actually ingest; anything it cannot (xz, oversized) is reported missing so
 * the next client push stores it natively, instead of being stuck at
 * redirect-tier forever. `ignore_upstream_cache_filter` remains the escape
 * hatch when a client wants everything stored locally regardless.
 */
export async function filterUpstreamPaths(
	db: D1,
	upstreams: Upstream[],
	missing: string[],
	guard?: ProbeGuard,
	ctx?: ExecutionContext,
	recheckAbsent = false
): Promise<{ missing: string[]; deferred: string[] }> {
	const signal = AbortSignal.timeout(PREFLIGHT_PROBE_BUDGET_MS);
	let remaining = missing;
	let probeBudget = MAX_UPSTREAM_PROBES;
	// Paths some upstream never answered for (budget, deadline, refusal, or a
	// transient probe failure): uncertainty, not absence.
	const deferred = new Set<string>();

	// Read all upstreams together before live probes. The entire closure scan
	// stays on its existing replica session; a large batch is never duplicated
	// on the primary by the single-read serving fallback.
	const verdictsByUpstream = await withSpan(ctx, 'preflight verdict lookup', () =>
		measure('preflightRead', () => cachedVerdicts(db, upstreams, missing))
	);
	// Destructive maintenance must not rely on a cached miss. Keep cached
	// coverage (which only retains data), but obtain fresh absence proofs.
	if (recheckAbsent)
		for (const verdicts of verdictsByUpstream.values())
			for (const [hash, verdict] of verdicts) if (verdict === VERDICT_ABSENT) verdicts.delete(hash);
	// Preflight asks whether ANY upstream covers a path, unlike serving where
	// priority determines whose signed narinfo wins. A later cached hit saves
	// probes against earlier upstreams too, without spending the probe budget.
	const cachedCoverage = new Set<string>();
	for (const upstream of upstreams) {
		for (const [hash, verdict] of verdictsByUpstream.get(upstream.id) ?? []) {
			if (filtersPath(upstream, verdict)) cachedCoverage.add(hash);
		}
	}
	remaining = missing.filter((hash) => !cachedCoverage.has(hash));

	for (const upstream of upstreams) {
		if (remaining.length === 0 || signal.aborted) break;

		const cached = verdictsByUpstream.get(upstream.id) ?? new Map<string, Verdict>();
		const unknown = remaining.filter((h) => !cached.has(h));

		// Skip an upstream currently in cooldown without burning probeBudget
		// or rate-limiter tokens; leave its unknown paths deferred.
		if (upstreamHealth.isCoolingDown(healthKey(upstream))) {
			for (const hash of unknown) deferred.add(hash);
			continue;
		}

		const toProbe = unknown.slice(0, probeBudget);
		probeBudget -= toProbe.length;
		// Rolling admission: a resolved probe immediately admits the next hash
		// instead of waiting out the slowest member of a fixed batch. The
		// platform caps concurrent outbound connections (~6) below this limit,
		// so the win is dropping the batch-sync stalls, not more parallelism.
		// A refused budget degrades, never fails: the unprobed remainder is
		// reported missing (the client uploads a few paths an upstream also
		// has) and the verdicts already gathered are still recorded. A 503
		// here threw away that work and failed the whole push.
		let refused = false;
		const probed = (
			await mapConcurrent(toProbe, PROBE_CONCURRENCY, async (hash) => {
				if (refused || signal.aborted) return null;
				if (!(await takeProbeBudget(guard))) {
					refused = true;
					return null;
				}
				const verdict = await probeUpstream(upstream, hash, signal);
				return verdict === null ? null : { hash, verdict };
			})
		).filter((r): r is { hash: string; verdict: Verdict } => r !== null);
		const answered = new Set(probed.map((p) => p.hash));
		for (const hash of unknown) if (!answered.has(hash)) deferred.add(hash);
		if (probed.length > 0) {
			const write = recordVerdicts(db, upstream.id, probed, guard?.env).catch((e) =>
				console.warn(`upstream_check record failed: ${e}`)
			);
			if (ctx) ctx.waitUntil(write);
			else await write;
		}

		const covered = new Set<string>();
		for (const p of probed) if (filtersPath(upstream, p.verdict)) covered.add(p.hash);
		remaining = remaining.filter((h) => !covered.has(h));
	}
	// An upstream the loop never reached leaves every remaining path unasked.
	if (signal.aborted) for (const hash of remaining) deferred.add(hash);

	return { missing: remaining, deferred: remaining.filter((h) => deferred.has(h)) };
}

/**
 * Upstream passthrough for the read path: fetch the upstream's narinfo
 * verbatim (it carries the upstream's signature, which clients already
 * trust). Together with the NAR redirect below, this makes a cache a complete
 * substituter for closures whose upstream-available paths were never pushed
 * (get-missing-paths filters them out), so `nix copy --from` works.
 *
 * Returns the narinfo text plus the upstream that served it, so callers can
 * apply the upstream's TTL to the response and trigger pull-through
 * persistence via `persistInto`.
 *
 * Fetches fan out concurrently but are awaited in priority order, so the
 * highest-priority hit still wins while a slow upstream ahead of it costs
 * max(latencies) instead of the old staircase's sum — the observed multi-
 * second cold misses were exactly one 2-3s upstream serialized before the
 * winner.
 */
export async function fetchUpstreamNarInfo(
	db: D1,
	upstreams: Upstream[],
	storePathHash: string,
	ctx: ExecutionContext | undefined,
	guard?: ProbeGuard
): Promise<{ text: string; upstream: Upstream } | null | UpstreamUncertain> {
	const cached = await serveVerdicts(db, upstreams, storePathHash, ctx);
	const candidates = upstreams.filter((u) => cached.get(u.id) !== VERDICT_ABSENT);
	if (candidates.length === 0) return null;
	const attempt = async (
		upstream: Upstream
	): Promise<{ text: string; upstream: Upstream } | null | UpstreamUncertain> => {
		try {
			if (upstreamHealth.isCoolingDown(healthKey(upstream))) {
				upstreamRefusal('probe', 'circuit_open', { upstreamId: upstream.id });
				return UPSTREAM_UNAVAILABLE;
			}
			if (!(await takeProbeBudget(guard))) {
				upstreamRefusal('probe', 'probe_budget', { upstreamId: upstream.id });
				return PROBE_REFUSED;
			}
			let probed = false;
			const result = await upstreamHealth.run(
				healthKey(upstream),
				async (): Promise<{ text: string; upstream: Upstream } | null | UpstreamUncertain> => {
					probed = true;
					const res = await probeFetch(`${upstream.url}/${storePathHash}.narinfo`);
					// Error bodies still occupy a connection until consumed or cancelled.
					if (res.status !== 200) await res.body?.cancel();
					if (res.status === 200) {
						const text = await readNarinfo(res);
						// Recording on any change actively corrects verdicts probed without
						// ingestibility knowledge (e.g. a redirect-mode HEAD before the
						// upstream flipped to persist), and records mis-signed bodies absent
						// (rechecked daily), so a re-signed upstream entry recovers on its
						// own. The ABSENT case always differs from the cached verdict —
						// known-absent upstreams were filtered out of the candidates.
						const parsed = parseNarInfo(text);
						if ((parsed?.storePath.split('/').pop() ?? '').slice(0, 32) !== storePathHash) {
							upstreamRefusal('probe', 'invalid_narinfo', { upstreamId: upstream.id });
							return UPSTREAM_UNAVAILABLE;
						}
						const fresh = await classifyNarinfo(upstream, text);
						if (cached.get(upstream.id) !== fresh) {
							recordVerdictDeferred(db, ctx, upstream.id, storePathHash, fresh, guard?.env);
						}
						if (fresh !== VERDICT_ABSENT) return { text, upstream };
						upstreamRefusal('probe', 'signature', { upstreamId: upstream.id });
					} else if (res.status === 404) {
						recordVerdictDeferred(db, ctx, upstream.id, storePathHash, VERDICT_ABSENT, guard?.env);
					} else {
						// Unexpected status (rate limit, block, outage): worth surfacing,
						// since the caller silently treats it as a miss.
						upstreamRefusal('probe', 'http_status', {
							upstreamId: upstream.id,
							status: res.status
						});
						return UPSTREAM_UNAVAILABLE;
					}
					return null;
				},
				UPSTREAM_UNAVAILABLE
			);
			if (!probed && result === UPSTREAM_UNAVAILABLE)
				upstreamRefusal('probe', 'circuit_open', { upstreamId: upstream.id });
			return result;
		} catch (e) {
			// transient upstream trouble: fall through to the next upstream
			upstreamRefusal('probe', 'network_or_timeout', {
				upstreamId: upstream.id,
				errorType: e instanceof Error ? e.name : 'unknown'
			});
			return UPSTREAM_UNAVAILABLE;
		}
	};

	// Fan out only up to (and including) the first upstream already believed
	// to hold the entry: the sequential path would not have probed past it
	// unless that belief proved stale live, so anything beyond stays lazy and
	// steady-state upstream traffic matches the old loop (typically one fetch).
	const firstBelieved = candidates.findIndex((u) => cached.has(u.id));
	const eager = firstBelieved === -1 ? candidates : candidates.slice(0, firstBelieved + 1);
	// A stale believed hit must not turn the remaining upstreams back into a
	// staircase of five-second timeouts. Bound the fan-out and retain priority
	// order, the probe budgets, and the same uncertainty/absence semantics.
	const batches = [eager];
	for (let start = eager.length; start < candidates.length; start += PROBE_CONCURRENCY)
		batches.push(candidates.slice(start, start + PROBE_CONCURRENCY));
	let uncertain: UpstreamUncertain | null = null;
	for (const batch of batches) {
		const inFlight = batch.map(attempt);
		for (let i = 0; i < inFlight.length; i++) {
			const hit = await inFlight[i];
			if (isUncertain(hit)) uncertain = hit;
			else if (hit) {
				// Losing probes outlive the early return so their verdicts still
				// record: the fan-out's extra fetches warm the verdict cache once
				// instead of repeating on every future cold read of this path.
				for (const p of inFlight.slice(i + 1)) ctx?.waitUntil(p);
				return hit;
			}
		}
	}
	return uncertain;
}

/**
 * URL of an upstream copy of a NAR file (e.g. "nar/<filehash>.nar.xz").
 * Verdicts ride the upstream_check table under a `nar:` pseudo-hash so hot
 * misses don't HEAD the upstream on every download; like the narinfo
 * verdicts, "present" is trusted for the upstream's TTL (an upstream GC'ing
 * a NAR inside that window would leave a stale redirect until re-probe).
 */
export async function findUpstreamNar(
	db: D1,
	upstreams: Upstream[],
	narPath: string,
	ctx: ExecutionContext | undefined,
	guard?: ProbeGuard,
	cached?: Map<number, Verdict>
): Promise<string | null | UpstreamUncertain> {
	const key = `nar:${narPath}`;
	cached ??= await serveVerdicts(db, upstreams, key, ctx);
	// A cached non-absent verdict is trusted without a live probe, so only the
	// unknowns ranked above the first such upstream need probing at all; it
	// doubles as the fallback when they all miss.
	let fallback: string | null = null;
	const unknowns: Upstream[] = [];
	for (const upstream of upstreams) {
		const verdict = cached.get(upstream.id);
		if (verdict === VERDICT_ABSENT) continue;
		if (verdict !== undefined) {
			fallback = `${upstream.url}/${narPath}`;
			break;
		}
		unknowns.push(upstream);
	}
	if (unknowns.length === 0) return fallback;

	// Concurrent probes, awaited in priority order: same winner as the old
	// sequential loop, without serializing a slow upstream ahead of it.
	// No signature check on NARs: the client verifies the downloaded bytes
	// against the NarHash of the (signature-checked) narinfo that named them.
	const inFlight = unknowns.map(async (upstream) => {
		if (upstreamHealth.isCoolingDown(healthKey(upstream))) return UPSTREAM_UNAVAILABLE;
		if (!(await takeProbeBudget(guard))) return PROBE_REFUSED;
		const probed = await probeUpstream(upstream, key);
		if (probed !== null) {
			recordVerdictDeferred(db, ctx, upstream.id, key, probed, guard?.env);
		}
		if (probed === null) return UPSTREAM_UNAVAILABLE;
		return probed === VERDICT_PRESENT ? `${upstream.url}/${narPath}` : null;
	});
	let uncertain: UpstreamUncertain | null = null;
	for (let i = 0; i < inFlight.length; i++) {
		const url = await inFlight[i];
		if (isUncertain(url)) {
			uncertain = url;
			continue;
		}
		if (url) {
			// Losers keep running via waitUntil so their verdicts still record.
			for (const p of inFlight.slice(i + 1)) ctx?.waitUntil(p);
			return url;
		}
	}
	return fallback ?? uncertain;
}

// Per-isolate front for the store's edge-cached redirect resolution
// (serveUpstreamNar): a fleet pulling one closure asks for each NAR once per
// client, and this saves those repeats the loopback. Entries never outlive
// the edge entry they came from (remainingFreshMs), and clearUpstreamsMemo
// drops them on registry and cache edits in this isolate.
const NAR_REDIRECT_TTL_MS = 5 * 60 * 1000;
const NAR_REDIRECT_MEMO_MAX_ENTRIES = 20_000;
const narRedirectMemo = new AsyncMemo<UpstreamNarRedirect>(
	NAR_REDIRECT_TTL_MS,
	NAR_REDIRECT_MEMO_MAX_ENTRIES,
	6_000
);

/**
 * Upstream-NAR redirect URL for a cache — or, with a null cache, for the root
 * proxy against the union of live caches' upstreams. Uncached: the store
 * serves this behind the edge (serveUpstreamNar), and the gateway memoizes
 * the loopback result (upstreamNarRedirect). Resolution reads a replica;
 * verdict writes are deferred (recordVerdictDeferred).
 */
export async function resolveUpstreamNar(
	env: Env,
	ctx: ExecutionContext | undefined,
	cache: { id: number; name: string } | null,
	filename: string,
	ip?: string | null
): Promise<string | null | undefined> {
	const narPath = `nar/${filename}`;
	// One round trip: the registry (fresh, not the per-isolate config memo —
	// this fills an hour-long edge entry, and a memo up to ten minutes stale
	// in this isolate would refill a redirect that a registry, subscription
	// or cache-lifecycle edit had just purged, an edit other isolates' memos
	// never hear about) plus every upstream's verdict for this NAR.
	const [upstreamRows, subs, caches, verdictRows] = await withSpan(
		ctx,
		'upstream redirect lookup',
		() =>
			hedgedReplicaRead(env.ATTIC_DB, ctx, (session) =>
				dbBatch(session, [
					...upstreamConfigStatements(session),
					session
						.prepare(
							'SELECT upstream_id, present, checked_at FROM upstream_check WHERE store_path_hash = ?1'
						)
						.bind(`nar:${narPath}`)
				])
			)
	);
	// The config is in hand, so the session below only carries verdict writes.
	const session = readSession(env.ATTIC_DB);
	const config = parseUpstreamConfig([upstreamRows, subs, caches]);
	// The cache was deleted, or its name reused, since the gateway resolved it.
	if (cache && !config.caches.some((c) => c.id === cache.id && c.name === cache.name))
		return undefined;
	const upstreams = cache
		? await upstreamsForCache(session, cache, undefined, config)
		: await allLiveUpstreams(session, undefined, config);
	// The work worth charging is the fan-out below, so a cache with no
	// upstreams keeps its plain 404 even under budget pressure.
	if (upstreams.length > 0) {
		await requireBackendReadBudget(env, ip);
	}
	const url = await findUpstreamNar(
		session,
		upstreams,
		narPath,
		ctx,
		{ env, ip: ip ?? null },
		freshVerdicts(verdictRows.results as VerdictRow[], upstreams)
	);
	// A refused budget is not a verdict: throw rather than return, so neither
	// the memo nor the edge records it and organic requests keep resolving
	// once the window rolls.
	if (isUncertain(url)) throw new AdmissionError('Upstream temporarily unavailable');
	return url;
}

/** A resolved redirect and how long its source may still be reused. */
export interface UpstreamNarRedirect {
	url: string | null;
	freshMs: number;
}

/** Per-isolate memo in front of `load`, keyed by the store path it resolves
 * (upstreamNarPath, which carries the cache identity), for at most
 * NAR_REDIRECT_TTL_MS and never past the loaded entry's own freshness. */
export async function upstreamNarRedirect(
	key: string,
	load: () => Promise<UpstreamNarRedirect>
): Promise<string | null> {
	const resolved = await narRedirectMemo.get(key, load, (r) =>
		Math.min(NAR_REDIRECT_TTL_MS, r.freshMs)
	);
	return resolved.url;
}

// --- registry resolution -----------------------------------------------------

export type UpstreamMode = 'off' | 'redirect' | 'persist';

/** The single spelling of mode-string normalization: unknown values degrade
 * to redirect (the safe default) everywhere — resolution, admin CRUD, forms. */
export function normalizeUpstreamMode(raw: unknown): UpstreamMode {
	return raw === 'persist' ? 'persist' : raw === 'off' ? 'off' : 'redirect';
}

export interface RegistryRow {
	id: number;
	url: string;
	public_key: string | null;
	ttl: number | null;
	default_mode: string;
	enforced: number;
	position: number;
	nix_default: number;
}

export interface UpstreamConfig {
	/** Registry rows in query order (admin-controlled position). */
	upstreams: RegistryRow[];
	/** cache id -> upstream id -> override mode. */
	overrides: Map<number, Map<number, string>>;
	/** Live caches ordered by (priority, name) — the persistInto tiebreak. */
	caches: { id: number; name: string }[];
}

// Read-path misses arrive in mass-query bursts; the registry is tiny and
// changes rarely, so memoize the whole config per isolate. Config edits lag
// at most the TTL, which is negligible next to the upstream-TTL edge caching
// of the responses built from it (edits also purge those; see the admin
// actions). Ten minutes: at 60 s the three-statement refill ran ~3k times a
// day across isolates for a config that changes a few times a month.
const UPSTREAMS_MEMO_TTL_MS = 10 * 60_000;
const configMemo = new AsyncMemo<UpstreamConfig>(UPSTREAMS_MEMO_TTL_MS, 1);
export const UPSTREAM_CONFIG_TAG = 'upstream-config';
type ConfigWire = Omit<UpstreamConfig, 'overrides'> & {
	overrides: [number, [number, string][]][];
};
const configFills = new ReadCoalescer<UpstreamConfig>(
	'upstreamConfig',
	STORE_METADATA_HEADER_TIMEOUT_MS - 1000
);
/** Fills read D1 rather than an older isolate memo. As with other edge
 * entries, replica lag and in-flight fills can still race a purge.
 * No stale-on-error for trust configuration. */
export async function serveUpstreamConfig(env: Env, ctx?: ExecutionContext): Promise<Response> {
	const config = await configFills.get('config', () =>
		hedgedReplicaRead(env.ATTIC_DB, ctx, fetchUpstreamConfig)
	);
	const wire: ConfigWire = {
		...config,
		overrides: [...config.overrides].map(([id, modes]) => [id, [...modes]])
	};
	return Response.json(wire, {
		headers: {
			'Cache-Control': `public, max-age=${UPSTREAMS_MEMO_TTL_MS / 1000}, must-revalidate`,
			'Cache-Tag': UPSTREAM_CONFIG_TAG
		}
	});
}

/** Consult the purgeable edge snapshot on every use. Retaining it in an
 * isolate memo would hide completed tag purges until that memo expired. */
export async function cachedUpstreamConfig(
	env: Env,
	ctx?: ExecutionContext
): Promise<UpstreamConfig> {
	if (!ctx?.exports?.CachedStore) return upstreamConfig(env.ATTIC_DB, ctx);
	const request = internalRequest(env, '/_upstream_config/v1');
	const { value: wire } = await withSpan(ctx, 'upstream configuration loopback', () =>
		readStoreMetadata(
			ctx,
			request,
			() => serveUpstreamConfig(env, ctx),
			(response) =>
				internalJson<ConfigWire>(response, 'Upstream configuration temporarily unavailable'),
			(response) => remainingFreshMs(response.headers) <= 0
		)
	);
	return { ...wire, overrides: new Map(wire.overrides.map(([id, modes]) => [id, new Map(modes)])) };
}

export function clearUpstreamsMemo(): void {
	configFills.clear();
	upstreamHealth.clear();
	narRedirectMemo.clear();
	configMemo.clear();
}

/** Uncached registry load; admin surfaces (registryUsage) share it so their
 * resolution can never drift from the read path's. */
export async function fetchUpstreamConfig(db: D1): Promise<UpstreamConfig> {
	return parseUpstreamConfig(await dbBatch(db, upstreamConfigStatements(db)));
}

/** The registry reads behind UpstreamConfig, for callers batching more. */
function upstreamConfigStatements(db: D1): D1PreparedStatement[] {
	return [
		db.prepare(
			'SELECT id, url, public_key, ttl, default_mode, enforced, position, nix_default ' +
				'FROM upstream ORDER BY position, id'
		),
		db.prepare('SELECT cache_id, upstream_id, mode FROM cache_upstream'),
		db.prepare('SELECT id, name FROM cache WHERE deleted_at IS NULL ORDER BY priority, name')
	];
}

function parseUpstreamConfig([upstreams, subs, caches]: { results: unknown[] }[]): UpstreamConfig {
	const overrides = new Map<number, Map<number, string>>();
	for (const row of subs.results as { cache_id: number; upstream_id: number; mode: string }[]) {
		let entry = overrides.get(row.cache_id);
		if (!entry) overrides.set(row.cache_id, (entry = new Map()));
		entry.set(row.upstream_id, row.mode);
	}
	return {
		// Old rows predate URL validation. Refuse them on the read path too so
		// an upgrade cannot retain an unsafe anonymous-fetch destination.
		upstreams: (upstreams.results as RegistryRow[]).filter(
			(row) => !('error' in validateUpstreamUrl(row.url))
		),
		overrides,
		caches: caches.results as { id: number; name: string }[]
	};
}

function upstreamConfig(db: D1, ctx?: ExecutionContext): Promise<UpstreamConfig> {
	return configMemo.get('config', () =>
		withSpan(ctx, 'upstream config lookup', () => hedgedReplicaRead(db, ctx, fetchUpstreamConfig))
	);
}

/**
 * A cache's effective mode for one registry entry: the override row when it
 * exists, the registry default otherwise. Enforced entries participate at
 * least as redirect — a cache can decline persist, never the trust itself.
 */
export function effectiveUpstreamMode(
	entry: { default_mode: string; enforced: number },
	override: string | undefined
): UpstreamMode {
	const mode = normalizeUpstreamMode(override ?? entry.default_mode);
	if (mode === 'off' && entry.enforced) return 'redirect';
	return mode;
}

/** The enabled upstreams of one cache, in registry (position) order. */
export async function upstreamsForCache(
	db: D1,
	cache: { id: number; name: string },
	ctx?: ExecutionContext,
	config?: UpstreamConfig
): Promise<Upstream[]> {
	config ??= await upstreamConfig(db, ctx);
	const overrides = config.overrides.get(cache.id);
	const out: Upstream[] = [];
	for (const entry of config.upstreams) {
		const mode = effectiveUpstreamMode(entry, overrides?.get(entry.id));
		if (mode === 'off') continue;
		out.push({
			id: entry.id,
			url: entry.url,
			publicKey: entry.public_key,
			ttl: entry.ttl,
			mode,
			persistInto: mode === 'persist' ? cache.name : null,
			nixDefault: entry.nix_default === 1
		});
	}
	return out;
}

/**
 * The root proxy's upstream set: every registry entry enabled for at least
 * one live cache, in registry (position) order. persistInto resolves to the first cache
 * (by priority, name) whose effective mode is persist. With no live caches,
 * enforced/default-enabled entries still serve the root.
 */
export async function allLiveUpstreams(
	db: D1,
	ctx?: ExecutionContext,
	config?: UpstreamConfig
): Promise<Upstream[]> {
	config ??= await upstreamConfig(db, ctx);
	const out: Upstream[] = [];
	for (const entry of config.upstreams) {
		let enabled = config.caches.length === 0 && effectiveUpstreamMode(entry, undefined) !== 'off';
		let persistInto: string | null = null;
		for (const cache of config.caches) {
			const mode = effectiveUpstreamMode(entry, config.overrides.get(cache.id)?.get(entry.id));
			if (mode === 'off') continue;
			enabled = true;
			if (mode === 'persist' && !persistInto) persistInto = cache.name;
		}
		if (!enabled) continue;
		out.push({
			id: entry.id,
			url: entry.url,
			publicKey: entry.public_key,
			ttl: entry.ttl,
			mode: persistInto ? 'persist' : 'redirect',
			persistInto,
			nixDefault: entry.nix_default === 1
		});
	}
	return out;
}
