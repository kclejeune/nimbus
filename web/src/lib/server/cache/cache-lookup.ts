// Memoized cache-row resolution for the hot serve/authorization and upload
// paths, which look the same row up once per store path of a mass-query or
// push burst. Cache rows change rarely, so a short TTL sheds most of those
// (replica) reads. Kept here with its hot-path consumers — mirroring the
// upstreamConfig memo in missing-paths.ts — rather than in db.ts, which is
// the stateless query mirror of the Rust worker's d1.rs.
//
// Cache-config mutations call invalidateCacheRow so the mutating isolate
// re-reads promptly; staleness stays bounded by the TTL there and in other
// isolates alike, the same contract upstreamConfig accepts. A keypair rotation is the most sensitive
// edit — an isolate holding a stale row keeps signing under the old key until
// the entry expires (its edge entries were already purged, so this is a
// bounded re-sign, not a security hole) — hence the short TTL. Returned rows
// are shared across callers in the isolate; treat them read-only.

import type { D1Database } from '@cloudflare/workers-types';
import { findCache, readSession, type CacheRow } from './db';
import { hedgedReplicaRead } from './read-hedge';
import type { ExecutionContext } from './platform';
import { TtlMemo } from './ttl-memo';
import { AsyncMemo } from './async-memo';

export const CACHE_ROW_TTL_MS = 30_000;
// A miss (unknown/just-deleted cache) is remembered only briefly so a
// create-then-serve race resolves quickly even in isolates that never saw the
// create (where invalidateCacheRow cannot reach).
const CACHE_ROW_MISS_TTL_MS = 5_000;
const CACHE_ROW_MEMO_MAX_ENTRIES = 10_000;
function entry(row: CacheRow | null) {
	return { row, refreshAt: Date.now() + 20_000 + Math.random() * 5000 };
}
const cacheRowMemo = new AsyncMemo<ReturnType<typeof entry>>(
	CACHE_ROW_TTL_MS,
	CACHE_ROW_MEMO_MAX_ENTRIES
);

// Shared visibility is a projection only. Never populate a signing or
// configuration memo from an edge response. Keep the original absolute expiry.
export type Visibility = Pick<CacheRow, 'id' | 'name' | 'is_public'> & { filledAt: number };
type Projection = Visibility | null | 'unavailable';
const visibility = new AsyncMemo<Projection>(CACHE_ROW_TTL_MS, CACHE_ROW_MEMO_MAX_ENTRIES);
const bypass = new TtlMemo<boolean>(CACHE_ROW_TTL_MS, CACHE_ROW_MEMO_MAX_ENTRIES);

/** A known denial applies even when another path doesn't use the loopback.
 * Undefined means no current denial, null means a confirmed deletion. */
export function visibilityDenial(name: string, id: number) {
	const row = visibility.peek(`${name}:${id}`);
	if (row === null) return null;
	return row && row !== 'unavailable' && row.is_public === 0 ? row : undefined;
}

export async function currentVisibility(
	db: D1Database,
	name: string,
	id: number,
	ctx: ExecutionContext,
	load: () => Promise<Projection>
) {
	const direct = () => findCacheCached(db, name, ctx);
	const key = `${name}:${id}`;
	// A local config edit may precede completion of the tag purge.
	if (bypass.get(name)) return direct();
	if (visibility.peek(key) === undefined && cacheRowMemo.peek(name)) return direct();
	const snapshot = await visibility.get(key, load, (row) => {
		if (row === null) return CACHE_ROW_MISS_TTL_MS;
		return row === 'unavailable' ? 0 : row.filledAt + CACHE_ROW_TTL_MS - Date.now();
	});
	// A replica cannot overturn a primary-backed denial. Do not prime the
	// independent full-row memo from here: a late fill can outlive this decision.
	if (snapshot === null) return null;
	if (snapshot === 'unavailable' || bypass.get(name)) return direct();
	const age = Date.now() - snapshot.filledAt;
	if (age < 0 || age >= CACHE_ROW_TTL_MS) return direct();
	if (snapshot.is_public && cacheRowMemo.peek(name)) return direct();
	return snapshot;
}

export interface CacheListRow {
	name: string;
	is_public: number;
	priority: number;
	compression: string;
	retention_period: number | null;
	retention_max_bytes: number | null;
}

// Token-independent: callers filter per token, so no caller-specific view
// (which would leak private names) is ever memoized.
const CACHE_LIST_KEY = 'all';
const cacheListMemo = new AsyncMemo<CacheListRow[]>(CACHE_ROW_TTL_MS, 1);

/** Drop memoized cache row(s); called by every cache-config mutation (the sole
 * choke point for cache-row writes), plus the list memo. Pass no name to
 * clear all, e.g. in tests. */
export function invalidateCacheRow(name?: string): void {
	if (name !== undefined) {
		visibility.clearPrefix(name + ':');
		bypass.set(name, true);
	} else {
		visibility.clear();
		bypass.clear();
	}
	cacheRowMemo.clear(name);
	cacheListMemo.clear();
}

/** Every live cache, memoized like rows; `admit` charges a memo miss. */
export async function listLiveCachesCached(
	db: D1Database,
	admit: () => Promise<void>
): Promise<CacheListRow[]> {
	return cacheListMemo.get(CACHE_LIST_KEY, async () => {
		await admit();
		const { results } = await readSession(db)
			.prepare(
				`SELECT name, is_public, priority, compression, retention_period, retention_max_bytes
				 FROM cache WHERE deleted_at IS NULL ORDER BY name`
			)
			.all<CacheListRow>();
		return results;
	});
}

/** findCache with the per-isolate memo, reading a replica session derived
 * here — the memo is shared isolate-wide, so a per-caller source choice
 * could not buy freshness anyway. Serve and upload paths — admin and
 * cache-config paths take the live db.findCache. */
export async function findCacheCached(
	db: D1Database,
	name: string,
	ctx?: ExecutionContext,
	admit?: () => Promise<void>
): Promise<CacheRow | null> {
	const started = Date.now();
	let loaded = false;
	let outcome = 'error';
	try {
		const current = await cacheRowMemo.get(
			name,
			async () => {
				loaded = true;
				if (admit) await admit();
				return entry(await hedgedReplicaRead(db, ctx, (session) => findCache(session, name)));
			},
			({ row }) => (row ? CACHE_ROW_TTL_MS : CACHE_ROW_MISS_TTL_MS)
		);
		const { row } = current;
		// A refresh spends the triggering client's backend admission when
		// supplied. A refusal leaves this hit free and normal expiry retries.
		if (row && ctx && Date.now() >= current.refreshAt) {
			current.refreshAt = Infinity;
			ctx.waitUntil(
				(async () => {
					const start = Date.now();
					let result = 'admission_failed';
					try {
						if (admit) await admit();
						result = 'failed';
						const fresh = await hedgedReplicaRead(db, ctx, (session) => findCache(session, name));
						result = cacheRowMemo.replaceIfCurrent(
							name,
							current,
							entry(fresh),
							fresh ? CACHE_ROW_TTL_MS : CACHE_ROW_MISS_TTL_MS
						)
							? 'updated'
							: 'discarded';
					} catch {
						// Keep the original deadline on admission or database failure.
					}
					console.log(
						JSON.stringify({
							event: 'nimbus.cache_refresh',
							cache: name,
							result,
							ms: Date.now() - start
						})
					);
				})()
			);
		}
		outcome = row ? 'found' : 'missing';
		return row;
	} finally {
		const ms = Date.now() - started;
		if (ms >= 500)
			console.log(
				JSON.stringify({ event: 'nimbus.cache_lookup', cache: name, loaded, outcome, ms })
			);
	}
}
