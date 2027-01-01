import type { D1Database } from '@cloudflare/workers-types';
import { withD1ReadBudget } from './d1-read-budget';
import { batchCandidates } from './candidate-batch';
import * as db from './db';
import { AdmissionError, CLIENT_IP_HEADER, requireBackendReadBudget } from './admission';
import type { ExecutionContext } from './platform';
import { stripSha256 } from '../attic/nix-base32';
import { hedgedReplicaRead } from './read-hedge';
import {
	findCacheCached,
	currentVisibility,
	visibilityDenial,
	CACHE_ROW_TTL_MS,
	type Visibility
} from './cache-lookup';
import { AsyncMemo } from './async-memo';
import { ReadCoalescer } from './read-coalescer';
import { measure, candidateMetadata } from './latency';
import {
	isStoreRecoveryBypassed,
	cancelStoreBody,
	readBestEffortViaStore,
	readStoreMetadata,
	readViaStore,
	STORE_METADATA_HEADER_TIMEOUT_MS,
	STORE_BEST_EFFORT_TIMEOUT_MS
} from './store-transport';
import { d1OverloadDelay } from './d1-pressure';

export const CANDIDATES_TAG = 'candidates';
export const candidateTag = (kind: string, hash: string) =>
	`candidate:${kind}:${stripSha256(hash)}`;

/** Every store miss about to touch D1/R2 is charged per client (the gateway
 * stamps the IP; a limiter key is not a response variation, so CachedStore
 * stays caller-independent), and not at all for internal loopbacks that carry
 * no IP — prefetch has its own budget, and a constant colo-wide key here made
 * one CI fleet's cold closure everyone's 503. */
export function chargeBackendRead(env: App.Platform['env'], request: Request): Promise<void> {
	return chargeClientRead(env, request.headers.get(CLIENT_IP_HEADER));
}

/** Charge one D1 read to a client's backend-read budget; free without an IP. */
async function chargeClientRead(env: App.Platform['env'], clientIp: string | null): Promise<void> {
	await requireBackendReadBudget(env, clientIp);
}

/** Stamp (or clear) the client IP the store charges its backend-read budget
 * to. Overwritten, never passed through: a client must not pick whose
 * budget it spends, and internal loopbacks that carry no IP are free. */
export function stampClientIp(headers: Headers, clientIp: string | null): void {
	if (clientIp) headers.set(CLIENT_IP_HEADER, clientIp);
	else headers.delete(CLIENT_IP_HEADER);
}

/** A request to an internal store route. The origin comes from
 * CACHE_BASE_URL, never the incoming request: it is part of the edge key,
 * and dev proxies rewrite the Host. */
export function internalRequest(
	env: App.Platform['env'],
	path: string,
	clientIp: string | null = null
): Request {
	const request = new Request(new URL(path, env.CACHE_BASE_URL || 'https://cache.internal'));
	stampClientIp(request.headers, clientIp);
	return request;
}

// Candidate metadata is invalidated actively (uploads, GC and visibility
// changes all purge its tags), but a refill right after a purge reads a
// replica that may not have the mutation yet, so the TTL is what bounds that
// race. Membership rarely changes and a stale positive fails safe (the
// store 404s a reaped object; visibility is re-read below), so it can live
// an hour — at 30 s prod paid a candidate D1 read per unified-endpoint
// request, half of all D1 reads. Empty lists refresh every five minutes;
// their confirmation threshold remains thirty seconds, independently of
// edge freshness, so a lagging refill cannot decide an older missing result.
// It is still served stale while it refreshes, for as long as a non-empty
// list: upstream-only paths are re-polled by every CI run, often hours
// apart, and past the stale window the edge refills them inline — that
// synchronous refill was the root-read latency tail. A stale empty entry
// is safe to serve for that long because it never decides a miss:
// Candidates.confirmEmpty re-reads it before an upstream miss or failure
// becomes the answer. stale-if-error=0 overrides the platform's indefinite
// default.
// The NAR manifest stays must-revalidate — a re-upload after GC changes its
// chunk keys.
// A week covers daily and weekend CI gaps. The 2026-09-30–10-11 samples
// still spent 61% of narinfo header time resolving candidates; empty entries
// served UPDATING had a 16 ms median versus 322 ms EXPIRED. Freshness and
// confirmation policies below remain independent of background reuse.
const CANDIDATE_STALE_SECONDS = 7 * 24 * 60 * 60;
const LONG_CACHE_CONTROL = `public, max-age=3600, stale-while-revalidate=${CANDIDATE_STALE_SECONDS}`;
const EMPTY_MAX_AGE_MS = 30_000;
const EMPTY_CACHE_CONTROL = `public, max-age=300, stale-while-revalidate=${CANDIDATE_STALE_SECONDS}, stale-if-error=0`;
/** A successful upstream body can reuse empty membership for an hour:
 * content-addressed upstream hits don't need a local holder. Final misses
 * still confirm membership after EMPTY_MAX_AGE_MS, independently of this
 * freshness policy; uploads also purge the candidate tag. The envelope's
 * own TTL is capped by the upstream body's max-age in serveAnonymousNarInfo. */
export const candidateCacheControl = (listed: boolean, upstreamHit = false): string =>
	listed
		? LONG_CACHE_CONTROL
		: upstreamHit
			? `${LONG_CACHE_CONTROL}, stale-if-error=0`
			: EMPTY_CACHE_CONTROL;
const SHORT_CACHE_CONTROL = 'public, max-age=30, must-revalidate';

// When a candidate list was read from D1. The edge keeps it with the entry,
// so the gateway judges staleness from the fill itself rather than from how
// the caching layer labels a stale-while-revalidate hit in CF-Cache-Status.
export const FILLED_AT_HEADER = 'X-Nimbus-Filled-At';

/** Internal metadata: edge-cached, evicted by tag on change. */
function cachedJson(body: unknown, tag: string, cacheControl: string): Response {
	return new Response(JSON.stringify(body), {
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': cacheControl,
			'Cache-Tag': `${CANDIDATES_TAG},${tag}`
		}
	});
}

/** Whether an entry is past the empty max-age. A missing or malformed stamp
 * counts as stale: confirming costs one memoized replica read, while wrongly
 * trusting it can hide a fresh upload behind a 404. */
function pastEmptyMaxAge(headers: Headers): boolean {
	const filledAt = Number(headers.get(FILLED_AT_HEADER));
	return !(filledAt > 0) || Date.now() - filledAt >= EMPTY_MAX_AGE_MS;
}

/** Release a loopback RPC result whose body will not be read: an unconsumed
 * body keeps the RPC result alive until GC ("RPC result was not disposed"). */
export async function disposeLoopback(response: Response | undefined): Promise<void> {
	await response?.body?.cancel().catch(() => {});
}

/**
 * Serve a read through the CachedStore loopback when it is available, else
 * directly. Caching-layer 502/520s and stalled headers get one uncached
 * attempt; source-body stalls abort the transfer so clients can retry.
 */
export function viaStore(
	ctx: ExecutionContext | undefined,
	request: Request,
	direct: () => Promise<Response>
): Promise<Response> {
	return readViaStore(ctx, request, direct);
}

/** The JSON body of an internal loopback response. Any non-2xx is a transient
 * refusal, retried no sooner than the store asked (a budget refusal's minute). */
export async function internalJson<T>(response: Response, unavailable: string): Promise<T> {
	if (!response.ok) {
		await response.body?.cancel();
		const retryAfter = Number(response.headers.get('Retry-After'));
		throw new AdmissionError(unavailable, retryAfter > 0 ? retryAfter : 2);
	}
	return response.json();
}

/** How much longer a loopback response is fresh: its max-age less the Age an
 * edge hit carries. Zero for no-store, a missing max-age, or a stale entry
 * served under stale-while-revalidate / stale-if-error. */
export function remainingFreshMs(headers: Headers): number {
	const cacheControl = headers.get('Cache-Control') ?? '';
	const maxAge = /(?:^|[\s,])max-age=(\d+)/.exec(cacheControl);
	if (!maxAge || /no-store/.test(cacheControl)) return 0;
	const age = Number(headers.get('Age')) || 0;
	return Math.max(0, Number(maxAge[1]) - age) * 1000;
}

const candidateFills = new ReadCoalescer<{ rows: db.LiveCacheRow[]; filledAt: number }>(
	'candidates',
	STORE_METADATA_HEADER_TIMEOUT_MS - 1000
);

/** Fresh candidate membership read from D1, coalesced across overlapping
 * fills in the isolate. Does not charge backend-read admission: callers
 * (serveCandidates, serveAnonymousNarInfo) already charged at store entry. */
export function readFreshCandidates(
	env: App.Platform['env'],
	kind: 'nar' | 'path',
	hash: string,
	ctx?: ExecutionContext
): Promise<{ rows: db.LiveCacheRow[]; filledAt: number }> {
	return candidateFills.get(`${kind}:${stripSha256(hash)}`, async () => ({
		rows:
			kind === 'path' && ctx && !isStoreRecoveryBypassed()
				? await batchCandidates(env.ATTIC_DB, hash, ctx)
				: await hedgedReplicaRead(env.ATTIC_DB, ctx, (session) =>
						readCandidateRows(session, kind, hash)
					),
		filledAt: Date.now()
	}));
}

/** Never exposed by the gateway: candidate rows contain private cache names.
 * Charges admission itself so the uncached fallback in loadCandidates pays
 * the same as a store miss. */
export async function serveCandidates(
	request: Request,
	env: App.Platform['env'],
	kind: 'nar' | 'path',
	hash: string,
	ctx?: ExecutionContext
): Promise<Response> {
	await chargeBackendRead(env, request);
	const { rows, filledAt } = await readFreshCandidates(env, kind, hash, ctx);
	const response = cachedJson(
		rows,
		candidateTag(kind, hash),
		candidateCacheControl(rows.length > 0)
	);
	response.headers.set(FILLED_AT_HEADER, String(filledAt));
	return response;
}

const candidateRows = (response: Response) =>
	internalJson<db.LiveCacheRow[]>(response, 'Candidate resolution temporarily unavailable');

export interface Candidates {
	/** A shared anonymous decision must survive membership confirmation,
	 * including when a deleted holder was filtered from rows. */
	deniedHolder?: Pick<db.LiveCacheRow, 'id' | 'name'>;
	/** Listed caches that still exist, with current visibility. */
	rows: db.LiveCacheRow[];
	/** Whether the edge entry listed any cache at all — a non-empty entry is
	 * the long-lived kind whose staleness confirmCandidates guards, even when
	 * every listed cache has since been deleted and `rows` is empty. */
	listed: boolean;
	/** Re-read an empty entry served past its max-age before a miss becomes
	 * final: it can predate an upload by the stale window, so it must not end
	 * in a 404 or an absence record unconfirmed. Null when there is nothing
	 * to confirm (a listed or fresh empty entry). */
	confirmEmpty(): Promise<db.LiveCacheRow[] | null>;
}

// No per-isolate memo in front of the loopback: repeats of one hash arrive
// minutes apart and from other colos, so a five-second positive memo hit
// 1 of 942 sampled lookups in prod (2026-09-27); the edge entry is the cache.
// candidateFills (behind the loopback) only joins fills still in flight.
// That historical gateway sample does not measure same-key origin overlap;
// metadataReads counters measure whether coalescing helps the current workload.
export function invalidateCandidates(kind: 'nar' | 'path', hash: string): void {
	const key = `${kind}:${stripSha256(hash)}`;
	candidateFills.clear(key);
	confirmedCandidates.clear(key);
	refreshedEmpty.clear(key);
}

export async function loadCandidates(
	env: App.Platform['env'],
	ctx: ExecutionContext | undefined,
	request: Request,
	kind: 'nar' | 'path',
	hash: string
): Promise<Candidates> {
	const canonical = stripSha256(hash);
	if (canonical.length > 256) return { rows: [], listed: false, confirmEmpty: async () => null };
	const internal = internalRequest(
		env,
		`/_meta/${kind}/${encodeURIComponent(canonical)}`,
		request.headers.get('CF-Connecting-IP')
	);
	const { response, value: rows } = await measure('candidateLoopback', () =>
		readStoreMetadata(
			ctx,
			internal,
			() => serveCandidates(internal, env, kind, canonical, ctx),
			candidateRows
		)
	);
	return resolveCandidates(env, ctx, request, kind, canonical, rows, response.headers);
}

/** Shared by standalone metadata and the anonymous narinfo envelope. */
export async function resolveCandidates(
	env: App.Platform['env'],
	ctx: ExecutionContext | undefined,
	request: Request,
	kind: 'nar' | 'path',
	canonical: string,
	rows: db.LiveCacheRow[],
	headers: Headers
): Promise<Candidates> {
	const stale = rows.length === 0 && pastEmptyMaxAge(headers);
	const edge = headers.get('CF-Cache-Status') ?? 'NONE';
	candidateMetadata(edge, rows.length > 0);
	// A single edge hit can avoid a cold gateway read. Do not fan out
	// loopbacks for a path held by many caches.
	const share =
		kind === 'path' &&
		rows.length === 1 &&
		!request.headers.has('Authorization') &&
		['HIT', 'UPDATING', 'STALE'].includes(edge);
	const visible = await measure('candidateVisibility', () =>
		withCurrentVisibility(env, rows, ctx, share)
	);
	return {
		rows: visible,
		deniedHolder: share && visible[0]?.is_public !== 1 ? rows[0] : undefined,
		listed: rows.length > 0,
		confirmEmpty: async () =>
			stale ? refreshEmptyCandidates(env, ctx, request, kind, canonical) : null
	};
}

// Candidate lists confirmed against the primary. A positive edge entry can
// outlive a membership change for its whole TTL when its refill raced
// replication; the cases where that hides something — the list names
// caches but none is readable by this caller, a cache is not listed as
// holding a NAR it just received, a winner no longer holds the object — are
// re-read here with a consistency guarantee. Memoized per isolate so a burst
// of such requests costs the primary one read per hash per minute, and a
// confirmed change evicts the stale edge entry.
const CONFIRMED_TTL_MS = 60_000;
const confirmedCandidates = new AsyncMemo<db.LiveCacheRow[]>(CONFIRMED_TTL_MS, 10_000);

export function clearCandidateMemos(): void {
	candidateFills.clear();
	confirmedCandidates.clear();
	refreshedEmpty.clear();
}

function readCandidateRows(
	session: D1Database,
	kind: 'nar' | 'path',
	canonical: string
): Promise<db.LiveCacheRow[]> {
	return kind === 'nar'
		? db.cachesWithNarHash(session, [`sha256:${canonical}`, canonical])
		: db.cachesWithStorePathHash(session, canonical);
}

/** Re-read a candidate list, charged to the requesting client, and evict
 * the edge entry when the membership differs from what it served. */
async function rereadCandidates(
	env: App.Platform['env'],
	ctx: ExecutionContext | undefined,
	request: Request,
	consistency: 'replica' | 'primary',
	kind: 'nar' | 'path',
	canonical: string,
	cached: db.LiveCacheRow[]
): Promise<db.LiveCacheRow[]> {
	await chargeClientRead(env, request.headers.get('CF-Connecting-IP'));
	const rows =
		consistency === 'replica'
			? await hedgedReplicaRead(env.ATTIC_DB, ctx, (replica) =>
					readCandidateRows(replica, kind, canonical)
				)
			: await readCandidateRows(db.primarySession(env.ATTIC_DB), kind, canonical);
	const ids = (list: db.LiveCacheRow[]) =>
		list
			.map((r) => r.id)
			.sort()
			.join(',');
	const store = ctx?.exports?.CachedStore;
	if (store && ids(rows) !== ids(cached)) {
		ctx.waitUntil(store.enqueuePurgeTags([candidateTag(kind, canonical)]).catch(() => {}));
	}
	return rows;
}

export async function confirmCandidates(
	env: App.Platform['env'],
	ctx: ExecutionContext | undefined,
	request: Request,
	kind: 'nar' | 'path',
	hash: string,
	cached: db.LiveCacheRow[],
	deniedHolder?: Pick<db.LiveCacheRow, 'id' | 'name'>
): Promise<db.LiveCacheRow[]> {
	const canonical = stripSha256(hash);
	const key = `${kind}:${canonical}`;
	const rows = await measure('candidateConfirm', () =>
		confirmedCandidates.get(key, () =>
			rereadCandidates(env, ctx, request, 'primary', kind, canonical, cached)
		)
	);
	// The same ID under a new name needs a fresh visibility check. Preserve
	// denials only for the exact holder checked earlier in this request.
	const eligible = deniedHolder
		? rows.filter((row) => row.id !== deniedHolder.id || row.name !== deniedHolder.name)
		: rows;
	return measure('candidateVisibility', () => withCurrentVisibility(env, eligible, ctx));
}

// Stale empty entries re-read on a replica: the same read, budget and
// consistency the synchronous refill of an expired entry used to have. An
// upload committed within the replica's lag can still be missed — and the
// root narinfo route then records the miss as absent for its TTL — exactly
// as a refill right after the upload's purge can miss it (see the
// Cache-Control note above). Confirming on the primary instead would close
// that window only here, at a primary read whenever the upstream lookup
// misses or fails; upstream hits never reach this. An empty result is
// memoized for the empty max-age, so upstream-only lookups of one hash cost
// an isolate at most one read per window, as the refill did. A found list
// is kept briefly too, so requests racing the edge purge it enqueued reuse
// it instead of re-reading and re-purging.
const REFRESHED_FOUND_MS = 5_000;
const refreshedEmpty = new AsyncMemo<db.LiveCacheRow[]>(EMPTY_MAX_AGE_MS, 10_000);

async function refreshEmptyCandidates(
	env: App.Platform['env'],
	ctx: ExecutionContext | undefined,
	request: Request,
	kind: 'nar' | 'path',
	canonical: string
): Promise<db.LiveCacheRow[]> {
	const rows = await measure('candidateRefresh', () =>
		refreshedEmpty.get(
			`${kind}:${canonical}`,
			() => rereadCandidates(env, ctx, request, 'replica', kind, canonical, []),
			(rows) => (rows.length ? REFRESHED_FOUND_MS : EMPTY_MAX_AGE_MS)
		)
	);
	return measure('candidateVisibility', () => withCurrentVisibility(env, rows, ctx));
}

/** Internal cache key contains only the numeric cache id. Re-read the
 * live projection from the primary and stamp BEFORE issuing SQL so even
 * slow fills and delayed purges cannot extend the visibility window. */
export async function serveVisibility(env: App.Platform['env'], id: number) {
	const filledAt = Date.now();
	const row = await withD1ReadBudget(() =>
		db.dbFirst<Pick<Visibility, 'id' | 'name' | 'is_public'>>(
			db
				.primarySession(env.ATTIC_DB)
				.prepare('SELECT id,name,is_public FROM cache WHERE id=?1 AND deleted_at IS NULL')
				.bind(id)
		)
	);
	return cachedJson(
		row ? { ...row, filledAt } : null,
		'visibility',
		row ? 'public, max-age=20, must-revalidate, stale-if-error=0' : 'no-store'
	);
}

async function sharedVisibility(
	env: App.Platform['env'],
	ctx: ExecutionContext,
	row: db.LiveCacheRow
) {
	return currentVisibility(env.ATTIC_DB, row.name, row.id, ctx, async () => {
		const request = internalRequest(env, '/_visibility/' + row.id);
		try {
			const { response, value } = await readStoreMetadata(
				ctx,
				request,
				// The projection is optional. Never repeat a stalled primary query.
				async () => {
					throw new AdmissionError('Visibility unavailable', 2);
				},
				(r) => internalJson<Visibility | null>(r, 'Visibility unavailable'),
				undefined,
				{ deadlineAt: performance.now() + 250 }
			);
			if (value === null) return null;
			const age = Date.now() - value.filledAt;
			const valid =
				value &&
				value.id === row.id &&
				value.name === row.name &&
				(value.is_public === 0 || value.is_public === 1) &&
				Number.isSafeInteger(value.filledAt) &&
				age >= 0 &&
				age < CACHE_ROW_TTL_MS;
			const sampled = Math.random() < 0.05;
			if (!valid || sampled)
				console.log(
					JSON.stringify({
						event: 'nimbus.visibility',
						sampled,
						edge: response.headers.get('CF-Cache-Status') ?? 'NONE',
						accepted: !!valid,
						ageMs: age
					})
				);
			return valid ? value : 'unavailable';
		} catch {
			// Never authorize on an unavailable or malformed projection.
			console.log(JSON.stringify({ event: 'nimbus.visibility', edge: 'ERROR', accepted: false }));
			return 'unavailable';
		}
	});
}

/**
 * Candidate rows are authorization input (is_public decides anonymous
 * reads), and their edge entry outlives a visibility change whenever the
 * refill raced replication. Take visibility from the cache row instead —
 * the per-isolate memo the per-cache routes already trust, bounded by its
 * own short TTL — and drop candidates whose cache is gone or was recreated
 * under the same name.
 */
async function withCurrentVisibility(
	env: App.Platform['env'],
	rows: db.LiveCacheRow[],
	ctx?: ExecutionContext,
	share = false
): Promise<db.LiveCacheRow[]> {
	const current = await Promise.all(
		rows.map(async (row) => {
			const denied = visibilityDenial(row.name, row.id);
			const loaded =
				denied !== undefined
					? denied
					: share && ctx?.exports?.CachedStore && !isStoreRecoveryBypassed()
						? await sharedVisibility(env, ctx, row)
						: await findCacheCached(env.ATTIC_DB, row.name, ctx);
			// A denial may have arrived while the replica lookup was pending.
			const latest = visibilityDenial(row.name, row.id);
			const cache = latest === undefined ? loaded : latest;
			return cache && cache.id === row.id ? { ...row, is_public: cache.is_public } : null;
		})
	);
	return current.filter((row) => row !== null);
}

export async function serveTouch(
	env: App.Platform['env'],
	cacheId: number,
	hash: string,
	request?: Request
): Promise<Response> {
	const suppliedDeadline = Number(request?.headers.get(TOUCH_DEADLINE_HEADER));
	const deadline = Math.min(
		Date.now() + STORE_BEST_EFFORT_TIMEOUT_MS,
		Number.isFinite(suppliedDeadline) && suppliedDeadline > 0 ? suppliedDeadline : Infinity
	);
	await db.touchObjectsForNarHash(env.ATTIC_DB, cacheId, hash, () => {
		request?.signal.throwIfAborted();
		if (d1OverloadDelay() > 0)
			throw new AdmissionError('Retention touch deferred during D1 overload', 5);
		// An RPC abort may not reach the origin; the stamped deadline still
		// prevents a queued probe from starting an unnecessary late write.
		if (Date.now() >= deadline) throw new AdmissionError('Retention touch deadline exceeded', 5);
	});
	return new Response('ok', {
		headers: {
			'Cache-Control': `public, max-age=${db.TOUCH_GRANULARITY_MS / 1000}, must-revalidate`
		}
	});
}

const TOUCH_FAILURE_BACKOFF_MS = 5_000;
const TOUCH_DEADLINE_HEADER = 'X-Nimbus-Touch-Deadline';
let touchRetryAt = 0;

function deferTouches(reason: string): void {
	const now = Date.now();
	// Concurrent failures share a backoff instead of extending it one by one.
	if (now < touchRetryAt) return;
	touchRetryAt = now + TOUCH_FAILURE_BACKOFF_MS;
	console.log(
		JSON.stringify({ event: 'nimbus.retention_touch', reason, retryMs: TOUCH_FAILURE_BACKOFF_MS })
	);
}

export async function touchViaStore(
	env: App.Platform['env'],
	ctx: ExecutionContext | undefined,
	cacheId: number,
	hash: string
): Promise<void> {
	if (Date.now() < touchRetryAt)
		throw new AdmissionError('Retention touch deferred after failure', 5);
	if (d1OverloadDelay() > 0) {
		deferTouches('d1_overload');
		throw new AdmissionError('Retention touch deferred during D1 overload', 5);
	}
	const internal = internalRequest(env, `/_touch/${cacheId}/${encodeURIComponent(hash)}`);
	internal.headers.set(TOUCH_DEADLINE_HEADER, String(Date.now() + STORE_BEST_EFFORT_TIMEOUT_MS));
	try {
		const response = await readBestEffortViaStore(ctx, internal, () =>
			serveTouch(env, cacheId, hash, internal)
		);
		cancelStoreBody(response);
		if (!response.ok) throw new Error(`Retention touch failed: ${response.status}`);
	} catch (error) {
		deferTouches('store_failure');
		throw error;
	}
}

export function readManifest(
	env: App.Platform['env'],
	hash: string,
	cacheId?: number,
	ctx?: ExecutionContext,
	compression?: string
): Promise<Awaited<ReturnType<typeof db.findNarWithChunks>>> {
	return hedgedReplicaRead(env.ATTIC_DB, ctx, (session) =>
		db.findNarWithChunks(session, [`sha256:${hash}`, hash], cacheId, compression)
	);
}

export async function serveManifest(
	env: App.Platform['env'],
	scope: string,
	hash: string,
	ctx?: ExecutionContext,
	compression?: string
): Promise<Response> {
	const found = await readManifest(
		env,
		hash,
		scope === 'public' ? undefined : Number(scope),
		ctx,
		compression
	);
	return cachedJson(found, candidateTag('nar', hash), SHORT_CACHE_CONTROL);
}

export async function loadManifest(
	env: App.Platform['env'],
	ctx: ExecutionContext | undefined,
	hash: string,
	cacheId?: number,
	compression?: string
): Promise<Awaited<ReturnType<typeof db.findNarWithChunks>>> {
	const scope = cacheId === undefined ? 'public' : String(cacheId);
	const suffix = compression ? `/${encodeURIComponent(compression)}` : '';
	const request = internalRequest(env, `/_manifest/${scope}/${encodeURIComponent(hash)}${suffix}`);
	return internalJson(
		await viaStore(ctx, request, () => serveManifest(env, scope, hash, ctx, compression)),
		'NAR manifest temporarily unavailable'
	);
}
