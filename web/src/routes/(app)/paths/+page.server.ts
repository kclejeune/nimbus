import { error } from '@sveltejs/kit';
import { readSession } from '$lib/server/cache/db';
import { AsyncMemo } from '$lib/server/cache/async-memo';
import {
	countAcrossCaches,
	likeTerm,
	newestAcrossCaches,
	toCrossCachePath,
	type CrossCachePath
} from '$lib/server/store-paths';
import { browsableCaches, IN_IDS } from '$lib/server/cache/cache-page';
import { parsePage } from '$lib/pagination';
import type { PageServerLoad } from './$types';

const PAGE_SIZE = 50;

/** The unfiltered pager's "of N": an index scan of every object in scope, so
 *  paging and revisits reuse it for a minute rather than recounting. */
const totals = new AsyncMemo<number>(60_000, 64);

export const load: PageServerLoad = async ({ platform, locals, url }) => {
	const db = platform?.env.ATTIC_DB;
	if (!db) throw error(500, 'Database binding unavailable');
	// Browse-only page: every query reads a replica session, keeping search
	// keystrokes (debounced client-side) off the write primary.
	const read = readSession(db);

	const { caches: inScope } = await browsableCaches(locals, db, read);

	// Any number of caches (?cache= repeats). Names outside the scope —
	// private without access or plain nonexistent — are indistinguishable
	// from "no such cache": dropped, or a 404 when none are left.
	const requested = new Set(url.searchParams.getAll('cache'));
	const selected = requested.size ? inScope.filter((c) => requested.has(c.name)) : inScope;
	if (requested.size && selected.length === 0) {
		throw error(404, `Cache "${[...requested][0]}" not found`);
	}

	const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
	const page = parsePage(url.searchParams.get('page'));
	const cacheNames = inScope.map((c) => c.name);

	// One row past the page detects "next".
	const ids = selected.map((c) => c.id);
	const offset = (page - 1) * PAGE_SIZE;
	let results: (CrossCachePath & { total?: number })[];
	let total: number;
	if (q) {
		// Defer cache/nar joins until after LIMIT so non-page matches skip PK
		// lookups; tiebreak on o.id to match idx_object_cache_created.
		({ results } = await read
			.prepare(
				`WITH matched AS (
				   SELECT o.id, o.cache_id, o.nar_id, o.store_path, o.store_path_hash, o.created_at,
				          COUNT(*) OVER () AS total
				   FROM object o
				   WHERE o.cache_id ${IN_IDS} AND o.store_path LIKE ?2 ESCAPE '\\'
				   ORDER BY o.created_at DESC, o.id DESC
				   LIMIT ?3 OFFSET ?4
				 )
				 SELECT m.store_path, m.store_path_hash, m.created_at, n.nar_size,
				        c.name AS cache_name, m.total
				 FROM matched m
				 JOIN cache c ON c.id = m.cache_id
				 JOIN nar n ON n.id = m.nar_id
				 ORDER BY m.created_at DESC, m.id DESC`
			)
			.bind(JSON.stringify(ids), likeTerm(q), PAGE_SIZE + 1, offset)
			.all<CrossCachePath & { total: number }>());
		total = results[0]?.total ?? 0;
	} else {
		// Unfiltered: per-cache index walks, not a sort of the whole scope.
		[results, total] = await Promise.all([
			newestAcrossCaches(read, ids, PAGE_SIZE + 1, offset),
			totals.get(JSON.stringify(ids), () => countAcrossCaches(read, ids))
		]);
	}

	return {
		caches: cacheNames,
		cacheFilter: requested.size ? selected.map((c) => c.name) : [],
		q,
		page,
		pageSize: PAGE_SIZE,
		total,
		hasMore: results.length > PAGE_SIZE,
		paths: results.slice(0, PAGE_SIZE).map(toCrossCachePath)
	};
};
