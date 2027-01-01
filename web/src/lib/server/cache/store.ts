import { upstreamRefusal } from './upstream-refusal';
// Cached read path of the binary-cache API, served behind the CachedStore
// entrypoint (worker-entry.ts) with Workers Caching enabled — on an edge cache
// hit none of this code runs, and neither D1 nor R2 is touched. Requests only
// arrive here after the gateway (router.ts) has authorized them, so nothing in
// this file may read Authorization or vary its output by caller.
//
// Workers Caching also owns Range handling: it strips Range before invoking
// the entrypoint, stores the full 200 response, and slices ranges itself — a
// Worker-returned 206 would never be stored, so no range logic lives here.

import {
	serveVisibility,
	serveManifest,
	loadManifest,
	readManifest,
	serveTouch,
	serveCandidates,
	readFreshCandidates,
	candidateTag,
	internalRequest,
	chargeBackendRead,
	invalidateCandidates,
	candidateCacheControl,
	CANDIDATES_TAG,
	FILLED_AT_HEADER
} from './metadata';
import { errorResponse, withVisibility } from '../attic/http';
import {
	addNarInfoSignature,
	buildNarInfo,
	buildNarInfoWithStatus,
	compressionExtension
} from '../attic/narinfo';
import { absoluteNarinfoUrl } from '../attic/nar-url';
import { extractPublicKey } from '../attic/signing';
import { ReadCoalescer } from './read-coalescer';
import { hedgedReplicaRead } from './read-hedge';
import { findCacheCached } from './cache-lookup';
import { AdmissionError, CLIENT_IP_HEADER } from './admission';
import * as db from './db';
import {
	allLiveUpstreams,
	cachedUpstreamConfig,
	serveUpstreamConfig,
	fetchUpstreamNarInfo,
	isUncertain,
	PROBE_REFUSED,
	resolveUpstreamNar,
	upstreamsForCache,
	upstreamTtlSecs,
	type Upstream
} from './missing-paths';
import { clearAbsent, getProxyKeypair, pickReadableWinner } from './proxy';
import { purgeCoalesced } from './purge';
import { RateBudget } from './rate-budget';
import { TtlMemo } from './ttl-memo';
import {
	withR2Retry,
	withinMs,
	newFixedLengthStream,
	mapConcurrent,
	CACHEABLE_NAR_BYTES,
	type ExecutionContext
} from './platform';
import { measure, countLoopbackFallback, streamObservation } from './latency';
import { stripSha256 } from '../attic/nix-base32';
import { readRpcResult } from './rpc';
import {
	readStoreMetadata,
	withStoreRecovery,
	isStoreTransportFailure,
	nestedDeadlineAt,
	STORE_NARINFO_HEADER_TIMEOUT_MS
} from './store-transport';
import { withSpan } from './tracing';

type Env = App.Platform['env'];

// Version narinfo bodies when signing/representation policy changes. NAR body
// keys do not use this version and retain their content-addressed edge cache.
export const STORE_POLICY_VERSION = '3';
/** Every public NAR body; purged when a cache's visibility changes or it is
 * destroyed, since the unscoped body route cannot tell contributing caches
 * apart. */
export const PUBLIC_NARS_TAG = 'public-nars';

export const narBodyTag = (hash: string) => `nar-body:${stripSha256(hash)}`;
// NAR URLs identify raw content. Cache for a year; representation-changing
// repairs explicitly purge body and metadata tags together.
const NAR_CACHE_CONTROL = 'public, max-age=31536000, immutable';
// narinfo entries are invalidated actively — GC purges the tag of every
// object it deletes, uploads purge+rewarm on (re-)push, and keypair rotation
// re-keys via ?pk — so max-age only bounds staleness when a purge is missed
// (e.g. rate-limited during a mass sweep), and the worst case of that is a
// narinfo whose NAR has been reaped: the client falls back to building.
// stale-while-revalidate refreshes expiring entries off the critical path;
// stale-if-error keeps serving through origin incidents where honored.
const NARINFO_CACHE_CONTROL =
	'public, max-age=7776000, stale-while-revalidate=86400, stale-if-error=86400';
// Negative caching: absent paths (mostly upstream-filtered references) are
// re-queried by every closure walk, so an uncacheable 404 sends each walk to
// D1 for the whole set. The 404 carries the same narinfo tag a real entry
// would, and uploads purge it (invalidateAfterUpload), so a landed path
// becomes visible immediately; max-age bounds the invisibility when that
// purge is missed (worst case: the next CI run rebuilds the path and the
// re-push dedups server-side).
const NARINFO_404_CACHE_CONTROL = 'public, max-age=1800';

/**
 * Cache-Control for upstream passthrough narinfos: the edge holds them for
 * the upstream's TTL, then revalidates by re-invoking this worker, which
 * re-fetches the upstream live — CDN-driven revalidation, no cron involved.
 * An entry the upstream GC'd flips to a (cacheable, tagged) 404 at the next
 * revalidation, so staleness is bounded by the TTL.
 */
function upstreamNarinfoCacheControl(upstream: Upstream): string {
	const ttl = upstreamTtlSecs(upstream);
	return `public, max-age=${ttl}, stale-while-revalidate=86400, stale-if-error=86400`;
}

/**
 * The shared response for an upstream passthrough narinfo (per-cache and
 * root proxy): served with an absolute download URL and the upstream's own
 * signature (plus the proxy signature at the root), edge-cached for the
 * upstream's TTL, marked for pull-through when the winning upstream resolves
 * to a persist cache.
 */
function upstreamNarinfoResponse(
	hit: { text: string; upstream: Upstream },
	tags: string
): Response {
	const response = new Response(absoluteNarinfoUrl(hit.text, hit.upstream.url), {
		status: 200,
		headers: {
			'Content-Type': 'text/x-nix-narinfo',
			'Cache-Control': upstreamNarinfoCacheControl(hit.upstream),
			'Cache-Tag': tags,
			[UPSTREAM_MARKER_HEADER]: '1'
		}
	});
	if (hit.upstream.persistInto) {
		response.headers.set(PERSIST_CACHE_HEADER, hit.upstream.persistInto);
		response.headers.set(PERSIST_UPSTREAM_HEADER, hit.upstream.url);
	}
	return response;
}

/**
 * Internal response headers asking the gateway to pull-through this
 * passthrough into a cache. waitUntil work registered here in the RPC callee
 * is cancelled when the RPC session ends, so the download must ride the
 * gateway's execution context — the gateway reads these, spawns the ingest,
 * and strips them before responding. They are edge-cached with the entry, so
 * hits keep re-asking until ingestion lands and evicts the entry; ingest is
 * idempotent and exits early once the object exists.
 */
export const PERSIST_CACHE_HEADER = 'X-Nimbus-Persist-Cache';
export const PERSIST_UPSTREAM_HEADER = 'X-Nimbus-Persist-Upstream';

/**
 * Internal marker on every upstream passthrough narinfo, so the gateway can
 * classify the read as `upstream` in metrics regardless of status. Edge-cached
 * with the entry — correct, since it describes where the content came from —
 * and stripped by the gateway before the response leaves.
 */
export const UPSTREAM_MARKER_HEADER = 'X-Nimbus-Via-Upstream';

/** Cache-Tag attached to narinfo responses; GC purges it on object deletion. */
export function narinfoTag(cacheName: string, storePathHash: string): string {
	return `narinfo:${cacheName}:${storePathHash}`;
}

/**
 * Tag namespace for root-proxy upstream passthroughs. `~` is outside
 * CACHE_NAME_RE, so it can never collide with a real cache's tags; the
 * upstream revalidator purges these when an upstream GCs an entry.
 */
export const ROOT_UPSTREAM_TAG_NS = '~upstream';
/** Cache-wide tag on every root passthrough (narinfos and NAR redirects). */
export const ROOT_UPSTREAM_TAG = `cache:${ROOT_UPSTREAM_TAG_NS}`;

/** Cache-wide tag on narinfo responses, for one-call purges when a config
 * change invalidates all of them at once (keypair rotation re-signs every
 * narinfo). */
export function cacheTag(cacheName: string): string {
	return `cache:${cacheName}`;
}

/**
 * Extra tag on upstream passthrough narinfos only: upstream config changes
 * (registry edits, subscription mode changes) purge this instead of the whole
 * cacheTag, so locally-stored narinfos — whose bytes didn't change — stay
 * warm at the edge instead of cold-starting a mass-query stampede into D1.
 */
export function upstreamPassthroughTag(cacheName: string): string {
	return `upstream-pt:${cacheName}`;
}

function narinfoTags(cacheName: string, storePathHash: string): string {
	return `${narinfoTag(cacheName, storePathHash)},${cacheTag(cacheName)}`;
}

/**
 * narinfo URL as the gateway keys it for the edge cache: the pk param ties
 * cached entries to the signing identity, so keypair rotation invalidates
 * them instantly (see handleNarInfo in router.ts).
 */
export function keyedNarinfoUrl(
	origin: string,
	cacheName: string,
	storePathHash: string,
	keypair: string | null
): URL {
	const url = new URL(`${origin}/${cacheName}/${storePathHash}.narinfo`);
	url.searchParams.set('policy', STORE_POLICY_VERSION);
	if (keypair) {
		try {
			url.searchParams.set('pk', extractPublicKey(keypair));
		} catch {
			// no valid keypair: stored client sigs are served, nothing to vary on
		}
	}
	return url;
}

/** One root-proxy body key for envelope refills and gateway forwards. Cache
 * ids prevent name reuse from inheriting an old entry; a fixed query order
 * keeps identical narinfos on the same edge key. */
export function proxyNarinfoUrl(
	env: Env,
	cache: { id: number; name: string },
	storePathHash: string,
	publicKey: string | null
): URL {
	const url = new URL(internalRequest(env, `/_proxy/${cache.name}/${storePathHash}.narinfo`).url);
	url.searchParams.set('policy', STORE_POLICY_VERSION);
	url.searchParams.set('cache-id', String(cache.id));
	if (publicKey) url.searchParams.set('pk', publicKey);
	return url;
}

/** Map a NAR URL's trailing extension to its canonical codec name (`'none'`
 * for a bare `.nar`, undefined for an unknown alias). Keeping a closed set of
 * 5 canonical suffixes prevents cache-key busting while keeping multi-codec
 * NARs (`.nar`, `.nar.zst`, `.nar.gz`, `.nar.xz`, `.nar.br`) distinct in both
 * edge cache and D1 lookup. */
export function narExtensionCompression(filename: string): string | undefined {
	if (filename.endsWith('.zst') || filename.endsWith('.zstd')) return 'zstd';
	if (filename.endsWith('.gz') || filename.endsWith('.gzip')) return 'gzip';
	if (filename.endsWith('.xz')) return 'xz';
	if (filename.endsWith('.br')) return 'brotli';
	if (filename.endsWith('.nar')) return 'none';
	return undefined;
}

function canonicalNarSuffix(filename: string): string {
	return `.nar${compressionExtension(narExtensionCompression(filename) ?? '')}`;
}

/**
 * NAR URL as the gateway keys it for the edge cache, derived from the client
 * request so a store miss lands on the same origin.
 *
 * Public caches share one content-addressed entry: every cache referencing a
 * NAR hits the same key, so a miss reads D1+R2 once instead of once per cache.
 * That sharing is only sound while every reader of the entry is entitled to
 * the bytes — and authorization is per CACHE, while the store's lookup is by
 * nar HASH. For a private cache the two diverge: pull on any cache (anonymous,
 * on any public one) plus a known nar hash would otherwise read content held
 * only by the private cache. Private caches therefore get a cache-scoped path,
 * which puts the cache in the edge key AND makes serveNar verify the NAR is
 * reachable from it; the shared path enforces the same invariant from the
 * other side — serveNar resolves it only against NARs reachable from a live
 * public cache (findNarWithChunks). Edge hits skipping the store stay sound
 * because the key already carries the cache the gateway authorized.
 *
 * Scoped by id, not name. Private NAR responses have a year-long max-age,
 * so an entry outlives the cache that produced it; names are reusable
 * (purgeDeletedCache), so a name key would let a recreated cache inherit its
 * predecessor's NAR entries — the same inheritance destroyCache already
 * prevents for grants. Ids are AUTOINCREMENT and never reused.
 *
 * The cost falls only on private caches, and it is dedup, not work: N private
 * caches holding the same NAR now occupy N edge entries and pay N cold misses
 * instead of sharing one. Public reads are untouched.
 *
 * The query string is dropped: no legit NAR URL carries one, and forwarding it
 * would let a client mint unlimited distinct edge keys for the same NAR, each
 * a full D1+R2 miss.
 */
export function narStoreUrl(
	request: Request,
	cache: { id: number; is_public: number },
	filename: string
): URL {
	const url = new URL(request.url);
	// Fold arbitrary mid-name aliases (e.g. `<hash>.random.nar.zst`) while
	// preserving the canonical codec extension so multi-codec public NARs do
	// not collide on one edge entry.
	const canonical = `${filename.split('.')[0]}${canonicalNarSuffix(filename)}`;
	url.pathname =
		cache.is_public === 1 ? `/_nar_v2/${canonical}` : `/_nar_scoped_v2/${cache.id}/${canonical}`;
	url.search = '';
	return url;
}

/**
 * Invalidate published paths without warming through the cached loopback.
 * Post-response warm fetches coincided with CachedStore hung diagnostics;
 * leave population to the next client read while retaining every purge tag.
 */
export async function invalidateAfterUpload(
	ctx: ExecutionContext | undefined,
	cache: { name: string },
	storePathHash: string,
	narHash: string
): Promise<void> {
	// The root proxy's negative memo is per-isolate; this clears it where the
	// upload landed. The TTL bounds the other isolates.
	clearAbsent(storePathHash);
	narInfoObjects.clear(`${cache.name}:${storePathHash}`);
	invalidateCandidates('path', storePathHash);
	invalidateCandidates('nar', narHash);
	const store = ctx?.exports?.CachedStore;
	if (!store) return;
	try {
		// The root ~upstream tag evicts a lingering root-proxy passthrough of
		// the same path (uploads and pull-through ingestion both land here).
		// Coalesced across the isolate: one purge call per window, not per path.
		await purgeCoalesced(
			async (tags) => {
				readRpcResult(await store.enqueuePurgeTags(tags), () => {});
			},
			[
				narinfoTag(cache.name, storePathHash),
				narinfoTag(ROOT_UPSTREAM_TAG_NS, storePathHash),
				candidateTag('path', storePathHash),
				candidateTag('nar', narHash)
			]
		);
	} catch (error) {
		console.warn(
			JSON.stringify({
				event: 'nimbus.invalidate',
				phase: 'error',
				error: error instanceof Error ? error.message : String(error)
			})
		);
	}
}

export async function serveStore(
	request: Request,
	env: Env,
	ctx?: ExecutionContext
): Promise<Response> {
	return withStoreRecovery(() => serveStoreInner(request, env, ctx));
}

async function serveStoreInner(
	request: Request,
	env: Env,
	ctx?: ExecutionContext
): Promise<Response> {
	const segments = new URL(request.url).pathname.split('/').filter(Boolean);
	if (segments.length === 2 && segments[0] === '_upstream_config' && segments[1] === 'v1')
		return serveUpstreamConfig(env, ctx);
	if (segments.length === 2 && segments[0] === '_visibility' && /^\d+$/.test(segments[1]))
		return serveVisibility(env, Number(segments[1]));
	// Internal-only: the gateway exposes no route to individual shared chunks.
	if (segments.length === 2 && segments[0] === '_chunk') {
		const key = decodeURIComponent(segments[1]);
		const object = await withR2Retry(() => env.CACHE_BUCKET.get(key));
		if (!object) return errorResponse(404, 'Chunk not found');
		return new Response(object.body as unknown as BodyInit, {
			headers: {
				'Content-Type': 'application/octet-stream',
				'Content-Length': String(object.size),
				'Cache-Control': NAR_CACHE_CONTROL
			}
		});
	}
	// Internal metadata routes (metadata.ts). Candidates charge admission
	// themselves (their uncached fallback must pay too); touch and manifest
	// are loopbacks from within an already charged request.
	if (segments.length === 3 && segments[0] === '_meta' && ['path', 'nar'].includes(segments[1]))
		return serveCandidates(
			request,
			env,
			segments[1] as 'path' | 'nar',
			decodeURIComponent(segments[2]),
			ctx
		);
	if (segments.length === 3 && segments[0] === '_touch' && /^\d+$/.test(segments[1]))
		return serveTouch(env, Number(segments[1]), decodeURIComponent(segments[2]), request);
	if (
		(segments.length === 3 || segments.length === 4) &&
		segments[0] === '_manifest' &&
		/^(public|\d+)$/.test(segments[1])
	)
		return serveManifest(
			env,
			segments[1],
			decodeURIComponent(segments[2]),
			ctx,
			segments[3] ? decodeURIComponent(segments[3]) : undefined
		);
	// Charges its own budget, and only when there are upstreams to probe.
	if (segments[0] === UPSTREAM_NAR_PREFIX) {
		// Root: /_upstream_nar/~/<file>; per cache: /_upstream_nar/<name>/<id>/<file>.
		if (segments.length === 3 && segments[1] === ROOT_UPSTREAM_SCOPE)
			return serveUpstreamNar(request, env, ctx, null, decodeURIComponent(segments[2]));
		if (segments.length === 4 && /^\d+$/.test(segments[2]))
			return serveUpstreamNar(
				request,
				env,
				ctx,
				{ name: decodeURIComponent(segments[1]), id: Number(segments[2]) },
				decodeURIComponent(segments[3])
			);
		return errorResponse(404, 'Not found');
	}

	await chargeBackendRead(env, request);
	// v2 excludes old cross-version envelopes whose upstream body was signed
	// only by the upstream, even when its nested body cache is invalidated.
	if (segments.length === 2 && segments[0] === '_anonymous_narinfo_v2') {
		return serveAnonymousNarInfo(request, env, ctx, segments[1]);
	}

	// Root-proxy upstream fallback: the hash resolves to no local cache, so try
	// the union of every live cache's upstreams. Cached at the edge under this
	// internal path so mass queries for upstream-available paths don't re-probe.
	// Must precede the per-cache narinfo route, which would otherwise match
	// this path shape and read '_proxy_upstream' as a cache name.
	if (
		segments.length === 2 &&
		segments[0] === '_proxy_upstream' &&
		segments[1].endsWith('.narinfo')
	) {
		return serveRootUpstreamNarInfo(
			env,
			ctx,
			segments[1].slice(0, -'.narinfo'.length),
			request.headers.get(CLIENT_IP_HEADER)
		);
	}
	if (segments.length === 2 && segments[1].endsWith('.narinfo')) {
		return serveNarInfo(request, env, ctx, segments[0], segments[1].slice(0, -'.narinfo'.length));
	}
	// Root-proxy narinfo: same object, re-signed with the proxy keypair, cached
	// under a distinct internal path so per-cache entries never collide.
	if (segments.length === 3 && segments[0] === '_proxy' && segments[2].endsWith('.narinfo')) {
		return serveProxyNarInfo(env, ctx, segments[1], segments[2].slice(0, -'.narinfo'.length));
	}
	// NARs are content-addressed and shared across PUBLIC caches, so their
	// route carries no cache name: every public cache referencing a NAR hits
	// the same edge entry, and R2 is read once instead of per cache. The
	// gateway authorizes against the requested cache and stamps visibility
	// before forwarding here.
	if (segments.length === 2 && segments[0] === '_nar_v2') {
		return serveNar(request, env, ctx, segments[1]);
	}
	// Private caches take a cache-scoped route instead (narStoreUrl above).
	// Digits only: Number() would accept '', ' 3', '1e3' and '0x2', each a
	// different spelling of one id and so a distinct edge key for the same
	// bytes.
	if (segments.length === 3 && segments[0] === '_nar_scoped_v2') {
		if (!/^\d+$/.test(segments[1])) return errorResponse(400, 'Invalid cache scope');
		return serveNar(request, env, ctx, segments[2], Number(segments[1]));
	}
	return errorResponse(404, 'Not found');
}

/** Internal envelope: metadata never leaves the gateway, and the store selects
 * public caches only. The gateway rechecks visibility on EVERY edge hit before
 * releasing local bytes, just as it does with standalone candidate metadata. */
export interface AnonymousNarInfo {
	rows: db.LiveCacheRow[];
	winnerId: number | null;
	status: number;
	responseFilledAt: number;
	headers: [string, string][];
	text: string;
}

async function serveAnonymousNarInfo(
	request: Request,
	env: Env,
	ctx: ExecutionContext | undefined,
	hash: string
): Promise<Response> {
	if (hash.length !== 32) return errorResponse(400, 'Invalid store path hash');
	// Bound nested /_proxy and /_proxy_upstream loopbacks by the envelope's own
	// header timeout so a stalled one recovers before the gateway times out the
	// entire envelope and fires a duplicate origin attempt.
	const deadlineAt = nestedDeadlineAt(STORE_NARINFO_HEADER_TIMEOUT_MS);
	// Read candidates directly rather than nesting a /_meta/path loopback:
	// when both the envelope and /_meta expired together under SWR, a stale
	// /_meta snapshot forced this envelope to Cache-Control: no-store (BYPASS),
	// evicting the edge entry on every revalidation.
	const { rows, filledAt } = await readFreshCandidates(env, 'path', hash, ctx);
	const winner = pickReadableWinner(null, rows);
	let proxySigningAvailable = !winner;
	let response: Response;
	let text: string;
	try {
		// Reuse the existing narinfo edge entry on envelope refills. Refreshing
		// five-minute metadata must not turn an hour-long upstream TTL into a
		// live probe every five minutes. Only a combined MISS needs this nested
		// call; hits take one gateway loopback.
		const body = internalRequest(
			env,
			winner ? `/_proxy/${winner.name}/${hash}.narinfo` : `/_proxy_upstream/${hash}.narinfo`,
			request.headers.get(CLIENT_IP_HEADER)
		);
		let url = new URL(body.url);
		if (winner) {
			let pk: string | null = null;
			try {
				pk = extractPublicKey(await getProxyKeypair(env, ctx));
				proxySigningAvailable = true;
			} catch {
				/* Existing unsigned/stored-signature fallback. */
			}
			url = proxyNarinfoUrl(env, winner, hash, pk);
		} else {
			url.searchParams.set('policy', STORE_POLICY_VERSION);
		}
		const keyed = new Request(url, body);
		const result = await measure('store', () =>
			withSpan(ctx, 'narinfo body loopback', () =>
				readStoreMetadata(
					ctx,
					keyed,
					() => serveStore(keyed, env, ctx),
					(response) => response.text(),
					undefined,
					{ deadlineAt }
				)
			)
		);
		response = result.response;
		text = result.value;
	} catch (error) {
		// Keep candidate metadata available for the gateway's confirmation:
		// an upstream outage must not hide an upload behind a stale empty list.
		console.warn(`anonymous narinfo lookup failed: ${error}`);
		response =
			error instanceof AdmissionError
				? error.response()
				: errorResponse(503, 'Narinfo temporarily unavailable', undefined, { 'Retry-After': '60' });
		text = await response.text();
	}
	const envelope: AnonymousNarInfo = {
		rows,
		winnerId: winner?.id ?? null,
		status: response.status,
		responseFilledAt: Date.now() - (Number(response.headers.get('Age')) || 0) * 1000,
		headers: [...response.headers.entries()],
		text
	};
	// The combined entry must refresh when either membership or the narinfo
	// expires. Metadata retains its week-long reuse; the gateway separately
	// checks the narinfo's shorter lifetime before using its body. Never cache
	// errors, deletion races or local signing fallbacks. The envelope key has
	// no signing identity, so a fallback must retry key access on the next read.
	// Existing purges cover this key.
	const candidatePolicy = candidateCacheControl(rows.length > 0, !winner && response.ok);
	const age = (policy: string) => Number(/max-age=(\d+)/.exec(policy)?.[1] ?? 0);
	const ttl = Math.max(
		0,
		Math.min(
			age(candidatePolicy) - Math.floor((Date.now() - filledAt) / 1000),
			age(response.headers.get('Cache-Control') ?? '')
		)
	);
	const cacheable =
		(response.ok || (!winner && response.status === 404)) &&
		proxySigningAvailable &&
		!response.headers.get('Cache-Control')?.includes('no-store');
	const tags = [CANDIDATES_TAG, candidateTag('path', hash), response.headers.get('Cache-Tag')]
		.filter(Boolean)
		.join(',');
	return Response.json(envelope, {
		headers: {
			'Cache-Control': cacheable
				? candidatePolicy.replace(/max-age=\d+/, `max-age=${ttl}`)
				: 'no-store',
			'Cache-Tag': tags,
			[FILLED_AT_HEADER]: String(filledAt)
		}
	});
}

// Both signing paths read the same rows. Share only overlapping fills,
// never signatures, visibility decisions or a caller's I/O promise.
const narInfoObjects = new ReadCoalescer<db.ObjectWithNarChunks | null>(
	undefined,
	STORE_NARINFO_HEADER_TIMEOUT_MS / 2
);
function readNarInfoObject(
	env: Env,
	ctx: ExecutionContext | undefined,
	cache: string,
	hash: string
) {
	return narInfoObjects.get(`${cache}:${hash}`, () =>
		hedgedReplicaRead(env.ATTIC_DB, ctx, (source) => db.findObjectWithChunks(source, cache, hash))
	);
}

async function serveProxyNarInfo(
	env: Env,
	ctx: ExecutionContext | undefined,
	cacheName: string,
	storePathHash: string
): Promise<Response> {
	if (storePathHash.length !== 32) return errorResponse(400, 'Invalid store path hash');

	const [cache, found, keypair] = await Promise.all([
		findCacheCached(env.ATTIC_DB, cacheName, ctx),
		readNarInfoObject(env, ctx, cacheName, storePathHash),
		getProxyKeypair(env, ctx).catch((e) => {
			console.warn(`proxy keypair unavailable, serving stored sigs: ${e}`);
			return null;
		})
	]);
	if (!cache) return errorResponse(404, `Cache not found: ${cacheName}`, 'NoSuchCache');
	// The gateway resolved this object before forwarding, so a miss here is a
	// deletion race — no upstream fallback at the root, no negative caching.
	if (!found) return errorResponse(404, 'Not found', 'NoSuchObject');

	const { text: narinfo, signed } = await buildNarInfoWithStatus(
		found.object,
		found.nar,
		found.chunks,
		keypair
	);

	// Same tags as the per-cache entry: GC/upload purges cover both.
	const response = narinfoResponse(narinfo, cacheName, storePathHash, cache.is_public === 1);
	// Key lookup or signing can fail even after the caller selected a ?pk key.
	// Never let that fallback poison either the body entry or an anonymous
	// envelope: recovery must produce a proxy-signed response on the next read.
	if (!signed) response.headers.set('Cache-Control', 'no-store');
	return response;
}

/**
 * Root-proxy upstream passthrough: add the proxy signature after the upstream
 * narinfo has been verified against its registered key. Clients need only the
 * proxy key, even before persistence or when ingestion is impossible. Retain
 * the upstream signature for ingest's independent trust recheck. Both hits
 * and misses carry the ROOT_UPSTREAM_TAG_NS tag so ingestion can evict them
 * once a path lands locally.
 */
async function serveRootUpstreamNarInfo(
	env: Env,
	ctx: ExecutionContext | undefined,
	storePathHash: string,
	clientIp: string | null
): Promise<Response> {
	if (storePathHash.length !== 32) return errorResponse(400, 'Invalid store path hash');

	try {
		const session = db.readSession(env.ATTIC_DB);
		const upstreams = await allLiveUpstreams(
			env.ATTIC_DB,
			ctx,
			await cachedUpstreamConfig(env, ctx)
		);
		// The cache-wide ~upstream tag lets registry changes purge every root
		// passthrough in one call, like cacheTag() does for a real cache.
		const tag = `${narinfoTag(ROOT_UPSTREAM_TAG_NS, storePathHash)},${ROOT_UPSTREAM_TAG}`;

		const hit =
			upstreams.length > 0
				? await fetchUpstreamNarInfo(session, upstreams, storePathHash, ctx, {
						env,
						ip: clientIp
					})
				: null;
		// A refused probe budget must not become an edge-cached 404 shared by
		// every client: errorResponse is no-store, so the refusal dies with this
		// response.
		if (isUncertain(hit)) {
			upstreamRefusal('outcome', hit === PROBE_REFUSED ? 'probe_budget' : 'upstream_unavailable');
			return errorResponse(
				503,
				hit === PROBE_REFUSED
					? 'Upstream probe budget exhausted'
					: 'Upstream temporarily unavailable',
				undefined,
				{
					'Retry-After': '60'
				}
			);
		}
		if (hit) {
			try {
				// Unknown-path 404s need no signing key or cold-isolate D1 read.
				const keypair = await getProxyKeypair(env, ctx);
				const text = await addNarInfoSignature(hit.text, keypair);
				return withVisibility(upstreamNarinfoResponse({ ...hit, text }, tag), true);
			} catch (error) {
				// A foreign-signature fallback would still fail for proxy-only clients.
				// Do not cache it: key access/signing must retry on the next request.
				upstreamRefusal('outcome', 'signing', {
					errorType: error instanceof Error ? error.name : 'unknown'
				});
				return errorResponse(503, 'Narinfo signing temporarily unavailable', undefined, {
					'Retry-After': '60'
				});
			}
		}
		const absent = errorResponse(404, 'Not found', 'NoSuchObject');
		absent.headers.set('Cache-Control', NARINFO_404_CACHE_CONTROL);
		absent.headers.set('Cache-Tag', tag);
		return withVisibility(absent, true);
	} catch (error) {
		upstreamRefusal('outcome', 'lookup_error', {
			errorType: error instanceof Error ? error.name : 'unknown'
		});
		throw error;
	}
}

// Upstream NAR redirects, resolved behind the edge so repeat requests for
// upstream-only NARs (most root NAR traffic) cost neither a verdict read nor a
// probe. Per-cache entries are keyed by id as well as name, so a cache
// recreated under an old name never inherits its predecessor's redirects;
// subscription, registry and cache-lifecycle edits purge the scope tags, and
// fills read the upstream configuration fresh (resolveUpstreamNar) so a purge
// is not undone by another isolate's stale memo.
//
// Both policies bound stale-on-error explicitly: Cloudflare's default serves a
// stale entry indefinitely when the refresh fails. A stale hit keeps integrity
// (clients verify NarHash) but not availability: the upstream may have
// dropped the NAR or be unreachable, and the client then falls back to
// building. That is the trade for riding out an upstream incident, so it is
// capped at an hour. A stale miss would turn upstream uncertainty into a
// cached absence, so a failed refresh must reach the gateway as its 503.
const UPSTREAM_NAR_PREFIX = '_upstream_nar';
const ROOT_UPSTREAM_SCOPE = '~';
const UPSTREAM_NAR_HIT_CACHE_CONTROL =
	'public, max-age=3600, stale-while-revalidate=300, stale-if-error=3600';
const UPSTREAM_NAR_MISS_CACHE_CONTROL = 'public, max-age=300, stale-if-error=0';

/** The store path serveUpstreamNar answers for `cache` (null: the root proxy). */
export function upstreamNarPath(cache: { id: number; name: string } | null, filename: string) {
	const scope = cache ? `${encodeURIComponent(cache.name)}/${cache.id}` : ROOT_UPSTREAM_SCOPE;
	return `/${UPSTREAM_NAR_PREFIX}/${scope}/${encodeURIComponent(filename)}`;
}

/** The redirect target as JSON (a URL or null), not a 302: the gateway's
 * loopback fetch would follow a redirect and pull the NAR through the worker. */
async function serveUpstreamNar(
	request: Request,
	env: Env,
	ctx: ExecutionContext | undefined,
	scope: { id: number; name: string } | null,
	filename: string
): Promise<Response> {
	// A refused budget or upstream uncertainty throws AdmissionError, which
	// both callers turn into a no-store 503 (caughtResponse, the gateway).
	const url = await resolveUpstreamNar(
		env,
		ctx,
		scope,
		filename,
		request.headers.get(CLIENT_IP_HEADER)
	);
	// Deleted, or recreated under this name since the gateway resolved it:
	// nothing to redirect to on this key, and nothing worth caching.
	if (url === undefined) return Response.json(null, { headers: { 'Cache-Control': 'no-store' } });
	return Response.json(url, {
		headers: {
			'Cache-Control': url ? UPSTREAM_NAR_HIT_CACHE_CONTROL : UPSTREAM_NAR_MISS_CACHE_CONTROL,
			'Cache-Tag': scope ? upstreamPassthroughTag(scope.name) : ROOT_UPSTREAM_TAG
		}
	});
}

/** The shared success response for a served narinfo (per-cache and root proxy). */
function narinfoResponse(
	narinfo: string,
	cacheName: string,
	storePathHash: string,
	isPublic: boolean
): Response {
	return withVisibility(
		new Response(narinfo, {
			status: 200,
			headers: {
				'Content-Type': 'text/x-nix-narinfo',
				'Cache-Control': NARINFO_CACHE_CONTROL,
				'Cache-Tag': narinfoTags(cacheName, storePathHash)
			}
		}),
		isPublic
	);
}

// Predictive reference prefetch: a narinfo served here missed the edge cache,
// and Nix's closure walk (`nix copy`, substitution) will ask for the direct
// references next — warm them through the CachedStore loopback so the client
// pays fewer cold misses on the walk. Already-warm entries are served by the
// edge without running this code, so repeat prefetches of a warmed path cost
// nothing downstream.
// The marker header rides every prefetch loopback and nothing else — the
// gateway strips it from client requests; isPrefetchLoopback is how the serve
// path recognizes one.
export const PREFETCH_MARKER_HEADER = 'X-Nimbus-Prefetch';

function isPrefetchLoopback(request: Request): boolean {
	return request.headers.get(PREFETCH_MARKER_HEADER) != null;
}

// Re-enabled behind guardrails after the 2026-07-08 incident, where per-miss
// fan-out under a cold mass query (~25 clients x dozens of refs x depth 2)
// stormed D1 with loopback invocations and upstream-verdict writes, 500ing
// narinfo/NAR serving until the cache warmed. The guardrails, each closing
// one incident ingredient:
//   - prefetch is env-gated (PREFETCH_DEPTH, unset/0 = off) and reaches
//     direct references only: a prefetch loopback never prefetches further
//     (the marker check below), so recursion is structurally impossible —
//     there is no depth number to mis-configure;
//   - prefetch loopbacks are local-only: a miss 404s (uncacheable) instead of
//     probing upstreams and recording verdicts — warming an upstream
//     passthrough is a real client miss's job;
//   - a fan-out budget caps total loopbacks no matter how many cold serves
//     race: colo-wide via the PREFETCH_LIMITER ratelimit binding (6000/min,
//     wrangler.jsonc — each warm is ~2 replica reads and zero primary work,
//     so this is a runaway backstop, not traffic shaping), falling back to a
//     per-isolate RateBudget tuned by PREFETCH_BUDGET where the binding is
//     absent (local dev, tests);
//   - a recently-prefetched memo collapses a fleet walking the same closure
//     into one warm per ref per window per isolate.
// Per-serve cap only — the colo-wide budget is the real governor, so this
// just bounds one pathological narinfo's share of it. 128 covers even large
// dev-shell/meta-package reference lists (typical packages have 5-30).
const PREFETCH_MAX_REFS = 128;
const PREFETCH_DEFAULT_BUDGET_PER_MIN = 240;
const PREFETCH_MEMO_TTL_MS = 5 * 60 * 1000;
const PREFETCH_MEMO_MAX_ENTRIES = 50_000;
const recentPrefetches = new TtlMemo<true>(PREFETCH_MEMO_TTL_MS, PREFETCH_MEMO_MAX_ENTRIES);
const prefetchBudget = new RateBudget(60_000);

function prefetchBudgetPerMin(env: Env): number {
	const raw = Number(env.PREFETCH_BUDGET);
	return Number.isFinite(raw) && raw > 0 ? raw : PREFETCH_DEFAULT_BUDGET_PER_MIN;
}

/**
 * One unit of prefetch fan-out budget. The ratelimit binding — colo-wide,
 * eventually consistent, exactly the permissive backstop speculative work
 * wants — when bound; the per-isolate RateBudget otherwise. A binding error
 * counts as refused: prefetch is speculative, so it fails closed (contrast
 * the device-auth limiter in router.ts, which is user-facing and fails open).
 */
async function takePrefetchBudget(env: Env): Promise<boolean> {
	if (env.PREFETCH_LIMITER) {
		try {
			return (await env.PREFETCH_LIMITER.limit({ key: 'prefetch' })).success;
		} catch {
			return false;
		}
	}
	return prefetchBudget.tryTake(prefetchBudgetPerMin(env));
}

function prefetchReferences(
	env: Env,
	ctx: ExecutionContext | undefined,
	request: Request,
	cacheName: string,
	servedHash: string,
	refsJson: string
): void {
	const store = ctx?.exports?.CachedStore;
	if (!store || !ctx?.waitUntil) return;
	if (isPrefetchLoopback(request)) return;
	// Off unless configured on (Number(undefined) is NaN, so unset stays off).
	if (!(Number(env.PREFETCH_DEPTH) > 0)) return;

	let refs: unknown;
	try {
		refs = JSON.parse(refsJson);
	} catch {
		return;
	}
	if (!Array.isArray(refs)) return;
	const candidates = [
		...new Set(
			refs
				.filter((r): r is string => typeof r === 'string' && r.length >= 32)
				.map((r) => r.slice(0, 32))
		)
	]
		.filter((h) => h !== servedHash)
		.slice(0, PREFETCH_MAX_REFS);

	if (candidates.length === 0) return;

	// Reuse the request URL as the base so the gateway's ?pk= cache keying is
	// preserved — the warmed entries must land under the keys clients hit.
	const base = new URL(request.url);
	// The budget take is async (the ratelimit binding), so the dedup-then-
	// spend loop rides waitUntil, off the response path. Dedup before
	// spending (a skipped ref costs nothing); once the budget refuses, stop
	// rather than scan on — the remaining refs are warmed by the next cold
	// serve after the window rolls. Warms overlap; only the budget takes are
	// sequential.
	ctx.waitUntil(
		(async () => {
			const toWarm: string[] = [];
			for (const hash of candidates) {
				const key = `${cacheName}:${hash}`;
				if (recentPrefetches.get(key)) continue;
				if (!(await takePrefetchBudget(env))) break;
				recentPrefetches.set(key, true);
				toWarm.push(hash);
			}
			await mapConcurrent(toWarm, 4, async (hash) => {
				const url = new URL(base);
				url.pathname = `/${cacheName}/${hash}.narinfo`;
				try {
					const res = await store.fetch(
						new Request(url, { headers: { [PREFETCH_MARKER_HEADER]: '1' } })
					);
					// narinfo bodies are tiny; consume so the cache write completes.
					await res.arrayBuffer();
				} catch {
					// best-effort
				}
			});
		})()
	);
}

async function serveNarInfo(
	request: Request,
	env: Env,
	ctx: ExecutionContext | undefined,
	cacheName: string,
	storePathHash: string
): Promise<Response> {
	if (storePathHash.length !== 32) return errorResponse(400, 'Invalid store path hash');

	const session = db.readSession(env.ATTIC_DB);
	const [cache, found] = await Promise.all([
		findCacheCached(env.ATTIC_DB, cacheName, ctx),
		readNarInfoObject(env, ctx, cacheName, storePathHash)
	]);
	if (!cache) return errorResponse(404, `Cache not found: ${cacheName}`, 'NoSuchCache');
	const isPublic = cache.is_public === 1;
	if (!found) {
		// Prefetch loopbacks stop at the local store (see the guardrail block
		// at PREFETCH_MARKER_HEADER). The errorResponse 404 is no-store, so it
		// can never mask the upstream fallback a real client miss runs below.
		if (isPrefetchLoopback(request)) {
			return errorResponse(404, 'Not found', 'NoSuchObject');
		}
		// Paths available upstream are filtered out of pushes, so a complete
		// closure needs the upstream's narinfo served through this cache. A
		// persist-mode subscription resolves into this cache (upstreamsForCache
		// sets persistInto).
		const upstreams = await upstreamsForCache(
			env.ATTIC_DB,
			cache,
			ctx,
			await cachedUpstreamConfig(env, ctx)
		);
		const hit = await fetchUpstreamNarInfo(session, upstreams, storePathHash, ctx, {
			env,
			ip: request.headers.get('CF-Connecting-IP')
		});
		// Uncacheable by design (errorResponse is no-store): a budget refusal
		// must never poison the shared edge cache with a false 404.
		if (isUncertain(hit)) {
			return withVisibility(
				errorResponse(
					503,
					hit === PROBE_REFUSED
						? 'Upstream probe budget exhausted'
						: 'Upstream temporarily unavailable',
					undefined,
					{ 'Retry-After': '60' }
				),
				isPublic
			);
		}
		if (hit) {
			return withVisibility(
				upstreamNarinfoResponse(
					hit,
					`${narinfoTags(cacheName, storePathHash)},${upstreamPassthroughTag(cacheName)}`
				),
				isPublic
			);
		}
		const absent = errorResponse(404, 'Not found', 'NoSuchObject');
		absent.headers.set('Cache-Control', NARINFO_404_CACHE_CONTROL);
		absent.headers.set(
			'Cache-Tag',
			`${narinfoTags(cacheName, storePathHash)},${upstreamPassthroughTag(cacheName)}`
		);
		return withVisibility(absent, isPublic);
	}

	const narinfo = await buildNarInfo(found.object, found.nar, found.chunks, cache.keypair);
	prefetchReferences(env, ctx, request, cacheName, storePathHash, found.object.refs);

	return narinfoResponse(narinfo, cacheName, storePathHash, isPublic);
}

// Stay below the outer 15 s source watchdog. Only retry before the
// first bytes of this immutable chunk have been handed to the pump.
async function cachedChunk(fetch: (signal: AbortSignal) => Promise<Response>, key: string) {
	const abort = new AbortController();
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	const start = async () => {
		const response = await fetch(abort.signal);
		if (abort.signal.aborted || !response.ok || !response.body) {
			void response.body?.cancel().catch(() => {});
			return response.status;
		}
		reader = response.body.getReader();
		const first = await reader.read();
		if (first.done) throw new Error('Empty cached chunk');
		// Let the pump write the prefix and pipe the native remainder directly.
		reader.releaseLock();
		return { first: first.value, body: response.body };
	};
	const result = await withinMs(
		start().catch(() => null),
		5000
	);
	if (typeof result === 'number' && !isStoreTransportFailure(result))
		throw new Error(`Chunk cache returned ${result}`);
	if (result && typeof result !== 'number') return result;
	abort.abort();
	void reader?.cancel().catch(() => {});
	countLoopbackFallback();
	console.warn(
		JSON.stringify({
			event: 'nimbus.store_transport',
			phase: 'chunk',
			key,
			reason: result === undefined ? 'timeout' : result === null ? 'transport_error' : result,
			recovery: 'r2'
		})
	);
	return null;
}

/** `cacheId` scopes the lookup to NARs that cache actually references; the
 * gateway passes it for private caches only (see narStoreUrl above). Unscoped
 * lookups resolve only NARs reachable from a live public cache. */
async function serveNar(
	request: Request,
	env: Env,
	ctx: ExecutionContext | undefined,
	filename: string,
	cacheId?: number
): Promise<Response> {
	const narHashRaw = filename.split('.')[0];
	if (!narHashRaw) return errorResponse(400, 'Invalid NAR path');
	const requestedCompression = narExtensionCompression(filename);

	// Read the manifest directly from D1 when available: serveNar already runs
	// behind a year-long immutable edge cache, so a nested /_manifest loopback
	// (30 s TTL) missed on nearly every NAR miss while adding another RPC hop.
	const found = await measure('manifest', () =>
		env.ATTIC_DB
			? readManifest(env, narHashRaw, cacheId, ctx, requestedCompression)
			: loadManifest(env, ctx, narHashRaw, cacheId, requestedCompression)
	);
	if (!found) {
		// The gateway turns this 404 into an upstream redirect when the cache
		// has upstreams (passthrough narinfo NAR URLs resolve that way).
		return errorResponse(404, 'Not found', 'NoSuchObject');
	}

	const { nar, chunks } = found;
	if (chunks.length === 0) return errorResponse(500, 'NAR has no chunks');
	if (chunks.length < nar.num_chunks) {
		return errorResponse(503, 'Some chunks of this NAR are missing', 'IncompleteNar');
	}

	const keys: string[] = [];
	for (const chunk of chunks) {
		const key = db.chunkKey(chunk);
		if (!key) return errorResponse(500, 'No key in remote file');
		keys.push(key);
	}

	const baseHeaders = new Headers({
		'Content-Type': 'application/x-nix-nar',
		// Immutable for both scopes: bodies are content-addressed, and before
		// touching the shared public key the gateway checks — on both the root
		// and the per-cache route — that a public cache currently holds the NAR
		// (cached candidate metadata, 30 s). A cached body is therefore only
		// reachable while that is true, whether or not the withdrawal purge
		// after a visibility flip or destroy succeeded; the purge is what
		// evicts the bytes, not a short TTL that every colo would pay for.
		'Cache-Control': NAR_CACHE_CONTROL,
		'Accept-Ranges': 'bytes',
		'Cache-Tag': `${cacheId === undefined ? PUBLIC_NARS_TAG : `private-nars:${cacheId}`},${narBodyTag(nar.nar_hash)}`
	});

	if (chunks.length === 1) {
		const object = await withR2Retry(() => env.CACHE_BUCKET.get(keys[0]));
		if (!object) return errorResponse(404, `File not found in storage: ${keys[0]}`);
		baseHeaders.set('Content-Length', String(object.size));
		return new Response(object.body as unknown as BodyInit, { status: 200, headers: baseHeaders });
	}

	// Multi-chunk: stream the stored files back to back (zstd and gzip both
	// concatenate cleanly), keeping a small window of R2 gets in flight ahead
	// of the chunk being piped, like the reference server's chunk prefetcher.
	// Two ahead rather than one: with one, an R2 TTFB slower than the current
	// chunk's pipe time stalls the stream at every boundary; two absorbs one
	// slow get without stacking connections against the platform's concurrent
	// outbound cap (pipe + 2 gets = 3).
	const PUMP_LOOKAHEAD = 2;
	const totalSize = chunks.every((c) => c.file_size != null)
		? chunks.reduce((sum, c) => sum + (c.file_size ?? 0), 0)
		: null;
	// Workers Paid does not raise the zone's 512 MB cacheable-object cap.
	// Cache individual chunks when the assembled response cannot be cached.
	const chunkStore =
		totalSize === null || totalSize > CACHEABLE_NAR_BYTES ? ctx?.exports?.CachedStore : undefined;
	// A known wire length lets the runtime reject incomplete responses.
	const { readable, writable } =
		totalSize === null
			? new TransformStream<Uint8Array, Uint8Array>()
			: newFixedLengthStream(totalSize);
	if (totalSize === null || totalSize > CACHEABLE_NAR_BYTES) {
		baseHeaders.set('Cache-Control', 'no-store');
	}
	const stream = streamObservation(keys.length, totalSize, narHashRaw, request);
	const pump = async () => {
		// Queue of gets for chunks not yet piped, in key order; fill() tops it
		// up to the lookahead window.
		const getChunk = async (
			key: string
		): Promise<{
			body: ReadableStream<Uint8Array>;
			source: 'cache' | 'r2';
			first?: Uint8Array;
		} | null> => {
			if (chunkStore) {
				const req = internalRequest(env, `/_chunk/${encodeURIComponent(key)}`);
				const body = await cachedChunk(
					(signal) => chunkStore.fetch(new Request(req, { signal })),
					key
				);
				if (body) return { ...body, source: 'cache' };
			}
			const object = await withR2Retry(() => env.CACHE_BUCKET.get(key));
			return object
				? { body: object.body as unknown as ReadableStream<Uint8Array>, source: 'r2' }
				: null;
		};
		const inFlight: ReturnType<typeof getChunk>[] = [];
		let next = 0;
		const fill = () => {
			while (next < keys.length && inFlight.length < PUMP_LOOKAHEAD) {
				const get = getChunk(keys[next++]);
				// Mark handled: when the pump aborts on an earlier chunk, a late
				// rejection here must not surface as an unhandled rejection. The
				// real await below still observes it.
				get.catch(() => {});
				inFlight.push(get);
			}
		};
		try {
			fill();
			for (let i = 0; i < keys.length; i++) {
				const object = await stream.wait(inFlight.shift()!, {
					index: i,
					key: keys[i],
					source: chunkStore ? 'cache' : 'r2'
				});
				fill();
				if (!object) throw new Error(`File not found in storage: ${keys[i]}`);
				await stream.pipe(
					async () => {
						if (object.first) {
							const writer = writable.getWriter();
							try {
								await writer.write(object.first);
							} catch (error) {
								void object.body.cancel(error).catch(() => {});
								throw error;
							} finally {
								writer.releaseLock();
							}
						}
						await object.body.pipeTo(writable, { preventClose: true, preventAbort: true });
					},
					chunks[i].file_size,
					object.source
				);
			}
			await writable.close();
		} catch (e) {
			// Cancel prefetched bodies so their connections don't linger for the
			// rest of the invocation.
			for (const get of inFlight) {
				get
					.then((o) => (o?.body as unknown as ReadableStream<Uint8Array> | undefined)?.cancel())
					.catch(() => {});
			}
			throw e;
		}
	};
	const pumping = pump()
		.then(() => stream.finish('ok'))
		.catch((e) => {
			stream.finish('error', e);
			return writable.abort(e).catch(() => {});
		});
	ctx?.waitUntil(pumping);

	if (totalSize != null) baseHeaders.set('Content-Length', String(totalSize));
	return new Response(readable, { status: 200, headers: baseHeaders });
}
