// Maintenance reads over the reference graph recorded by GC. Check actual
// object rows as well as child_id: a repair push is visible before ref-sync.
import { dbAll, dbFirst } from './db';
import {
	filterUpstreamPaths,
	findExistingPaths,
	upstreamTtlSecs,
	type ProbeGuard,
	type Upstream
} from './missing-paths';

type D1 = App.Platform['env']['ATTIC_DB'];
const PAGE_SIZE = 100;
const REFERENCE_SCAN_HASHES = 512;
const SMALL_CACHE_MAX_OBJECTS = 2048;
const SMALL_CACHE_MAX_EDGES = 16384;

/** Attached objects past the push grace: the only parents whose unresolved
 * edges count as uncovered. Bind ?1 = cache id, ?2 = grace cutoff. */
const LIVE_PARENT_WHERE = 'cache_id = ?1 AND created_at < ?2 AND detached_at IS NULL';

type ReferenceWindow = {
	hashes: string[];
	end: string | undefined;
	more: boolean;
	scanned: number;
};

/** Bounded cache-local window for small interactive caches: avoids stepping
 * through a large sibling cache's global object_ref keyspace. Returns null if
 * either the object count or unresolved-edge budget overflows, so callers fall
 * back safely to the global skip-scan without treating partial scans as full. */
async function localReferenceWindow(
	db: D1,
	cacheId: number,
	graceCutoff: string,
	after: string
): Promise<ReferenceWindow | null> {
	const countRow = await dbFirst<{ n: number }>(
		db
			.prepare(
				`SELECT COUNT(*) AS n FROM (
				   SELECT 1 FROM object INDEXED BY idx_object_cache_created
				   WHERE ${LIVE_PARENT_WHERE}
				   LIMIT ${SMALL_CACHE_MAX_OBJECTS + 1}
				 )`
			)
			.bind(cacheId, graceCutoff)
	);
	if (!countRow || countRow.n > SMALL_CACHE_MAX_OBJECTS) return null;
	const { results } = await dbAll<{ ref_hash: string }>(
		db
			.prepare(
				`SELECT r.ref_hash
				 FROM object o INDEXED BY idx_object_cache_created
				 CROSS JOIN object_ref r ON r.object_id = o.id
				 WHERE o.cache_id = ?1 AND o.created_at < ?2 AND o.detached_at IS NULL
				   AND r.child_id IS NULL AND r.ref_hash > ?3
				 LIMIT ${SMALL_CACHE_MAX_EDGES + 1}`
			)
			.bind(cacheId, graceCutoff, after)
	);
	if (results.length > SMALL_CACHE_MAX_EDGES) return null;
	const distinct = [...new Set(results.map((r) => r.ref_hash))].sort();
	const hashes = distinct.slice(0, REFERENCE_SCAN_HASHES);
	return {
		hashes,
		end: hashes.at(-1),
		more: distinct.length > REFERENCE_SCAN_HASHES,
		scanned: hashes.length
	};
}

export async function referenceWindow(db: D1, after = '') {
	// Skip-scan distinct ref_hash values via idx_object_ref_ref_hash: jumping
	// directly to the next hash avoids scanning thousands of duplicate edges
	// per popular reference (e.g. glibc).
	const { results } = await dbAll<{ ref_hash: string }>(
		db
			.prepare(
				`WITH RECURSIVE distinct_refs(ref_hash, n) AS (
				   SELECT (SELECT ref_hash FROM object_ref WHERE ref_hash > ?1 ORDER BY ref_hash LIMIT 1), 1
				   UNION ALL
				   SELECT (SELECT ref_hash FROM object_ref WHERE ref_hash > d.ref_hash ORDER BY ref_hash LIMIT 1), d.n + 1
				   FROM distinct_refs d
				   WHERE d.ref_hash IS NOT NULL AND d.n < ${REFERENCE_SCAN_HASHES + 1}
				 )
				 SELECT ref_hash FROM distinct_refs WHERE ref_hash IS NOT NULL`
			)
			.bind(after)
	);
	const hashes = results.slice(0, REFERENCE_SCAN_HASHES).map((r) => r.ref_hash);
	const end = hashes.at(-1);
	return {
		hashes,
		end,
		more: results.length > REFERENCE_SCAN_HASHES,
		scanned: hashes.length
	};
}

/** Sized to outlast a real push that spans the nightly run. */
export const INTEGRITY_PUSH_GRACE_MS = 6 * 3600_000;

/** Maintenance asks whether a path can be served, including an upstream
 * whose NAR cannot be ingested. Unanswered probes never prove absence. */
export async function checkReferences(
	db: D1,
	cacheName: string,
	upstreams: Upstream[],
	hashes: string[],
	guard?: ProbeGuard,
	recheckAbsent = false
) {
	const existing = await findExistingPaths(db, cacheName, hashes);
	const candidates = hashes.filter((h) => !existing.has(h));
	const missing: string[] = [],
		unverified: string[] = [];
	const batchSize = recheckAbsent
		? Math.max(1, Math.floor(200 / Math.max(1, upstreams.length)))
		: Math.max(1, candidates.length);
	for (let start = 0; start < candidates.length; start += batchSize) {
		const result = await filterUpstreamPaths(
			db,
			upstreams.map((u) => ({ ...u, mode: 'redirect' as const })),
			candidates.slice(start, start + batchSize),
			guard,
			undefined,
			recheckAbsent
		);
		const unknown = new Set(result.deferred);
		missing.push(...result.missing.filter((h) => !unknown.has(h)));
		unverified.push(...result.deferred);
	}
	return { missing, unverified };
}

export async function uncoveredReferences(
	db: D1,
	cacheId: number,
	upstreams: Upstream[],
	after = '',
	pageSize = PAGE_SIZE,
	{
		boundedScan = true,
		preferCacheLocal = false
	}: {
		boundedScan?: boolean;
		/** Interactive checks: try a bounded cache-local window before the
		 * global skip-scan (see localReferenceWindow). */
		preferCacheLocal?: boolean;
	} = {}
) {
	if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE)
		throw new Error('Invalid reference page size');
	const graceCutoff = new Date(Date.now() - INTEGRITY_PUSH_GRACE_MS).toISOString();
	// Short-circuit empty or grace-only caches before touching the global
	// object_ref table, so checking an empty cache completes in one indexed probe.
	const hasParent = await dbFirst(
		db
			.prepare(
				`SELECT 1 FROM object INDEXED BY idx_object_cache_created WHERE ${LIVE_PARENT_WHERE} LIMIT 1`
			)
			.bind(cacheId, graceCutoff)
	);
	if (!hasParent) return { references: [], next_cursor: null, scanned_hashes: 0 };
	const coverage = upstreams.map((u) => ({
		id: u.id,
		cutoff: new Date(Date.now() - upstreamTtlSecs(u) * 1000).toISOString()
	}));
	// Bound input work as well as output. A LIMIT on uncovered references alone
	// scans the entire covered graph when fewer than one page are missing.
	// Background GC follows empty scan windows and checkpoints their cursor.
	// Interactive callers expose scan progress, including empty windows.
	const window = boundedScan
		? ((preferCacheLocal ? await localReferenceWindow(db, cacheId, graceCutoff, after) : null) ??
			(await referenceWindow(db, after)))
		: undefined;
	const end = window?.end;
	if (window && !end) return { references: [], next_cursor: null, scanned_hashes: 0 };
	const coverageJson = JSON.stringify(coverage);
	// When bounded, filter the <=512 distinct window hashes against local
	// objects and upstream verdicts BEFORE touching object_ref, skipping all
	// edges of covered references (the 99% case).
	const sql = window
		? `WITH coverage AS MATERIALIZED (
			 SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.cutoff') AS cutoff
			 FROM json_each(?3)
			), uncovered_hashes(ref_hash) AS MATERIALIZED (
			 SELECT CAST(j.value AS TEXT) FROM json_each(?4) j
			 WHERE NOT EXISTS (SELECT 1 FROM object child JOIN nar n ON n.id = child.nar_id
			   WHERE child.cache_id = ?1 AND child.store_path_hash = j.value AND n.state = 'V')
			 AND NOT EXISTS (SELECT 1 FROM upstream_check uc JOIN coverage u ON uc.upstream_id = u.id
			   WHERE uc.store_path_hash = j.value AND uc.present <> 0 AND uc.checked_at >= u.cutoff)
			 AND EXISTS (SELECT 1 FROM object_ref r INDEXED BY idx_object_ref_ref_hash
			   CROSS JOIN object o ON o.id = r.object_id
			   WHERE r.ref_hash = j.value AND r.child_id IS NULL
			     AND o.cache_id = ?1 AND o.detached_at IS NULL AND o.created_at < ?2)
			 ORDER BY j.value
			 LIMIT ${pageSize + 1}
			), uncovered AS (
			 SELECT c.ref_hash, MIN(r.object_id) AS parent_id, COUNT(*) AS referrers
			 FROM uncovered_hashes c
			 CROSS JOIN object_ref r INDEXED BY idx_object_ref_ref_hash ON r.ref_hash = c.ref_hash
			 CROSS JOIN object o ON o.id = r.object_id
			 WHERE r.child_id IS NULL AND o.cache_id = ?1 AND o.detached_at IS NULL
			 AND o.created_at < ?2
			 GROUP BY c.ref_hash
			)
			SELECT u.ref_hash AS hash, MIN(j.value) AS name, u.referrers
			FROM uncovered u JOIN object o ON o.id = u.parent_id JOIN json_each(o.refs) j
			ON substr(j.value, 1, 32) = u.ref_hash
			GROUP BY u.ref_hash ORDER BY u.ref_hash`
		: `WITH coverage AS MATERIALIZED (
			 SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.cutoff') AS cutoff
			 FROM json_each(?4)
			), uncovered AS (
			 SELECT r.ref_hash, MIN(r.object_id) AS parent_id, COUNT(*) AS referrers
			 FROM object_ref r INDEXED BY idx_object_ref_ref_hash CROSS JOIN object o ON o.id = r.object_id
			 WHERE r.child_id IS NULL AND o.cache_id = ?1 AND o.detached_at IS NULL
			 AND r.ref_hash > ?2 AND o.created_at < ?3
			 AND NOT EXISTS (SELECT 1 FROM object child JOIN nar n ON n.id = child.nar_id
			   WHERE child.cache_id = ?1 AND child.store_path_hash = r.ref_hash AND n.state = 'V')
			 AND NOT EXISTS (SELECT 1 FROM upstream_check uc JOIN coverage u ON uc.upstream_id = u.id
			   WHERE uc.store_path_hash = r.ref_hash AND uc.present <> 0 AND uc.checked_at >= u.cutoff)
			 GROUP BY r.ref_hash ORDER BY r.ref_hash LIMIT ${pageSize + 1}
			)
			SELECT u.ref_hash AS hash, MIN(j.value) AS name, u.referrers
			FROM uncovered u JOIN object o ON o.id = u.parent_id JOIN json_each(o.refs) j
			ON substr(j.value, 1, 32) = u.ref_hash
			GROUP BY u.ref_hash ORDER BY u.ref_hash`;
	const { results } = await dbAll<{ hash: string; name: string; referrers: number }>(
		db
			.prepare(sql)
			.bind(
				...(window
					? [cacheId, graceCutoff, coverageJson, JSON.stringify(window.hashes)]
					: [cacheId, after, graceCutoff, coverageJson])
			)
	);
	const references = results.slice(0, pageSize).map(({ hash, name, referrers }) => ({
		hash,
		store_path: `/nix/store/${name}`,
		referrers
	}));
	const truncated = results.length > pageSize;
	const lastReturned = truncated ? references.at(-1)!.hash : null;
	const scannedHashes = window
		? lastReturned
			? window.hashes.indexOf(lastReturned) + 1
			: window.scanned
		: 0;
	return {
		references,
		scanned_hashes: scannedHashes,
		next_cursor: lastReturned ?? (window?.more ? end! : null)
	};
}
