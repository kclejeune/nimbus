import { error, json } from '@sveltejs/kit';
import { browsableCaches, IN_IDS } from '$lib/server/cache/cache-page';
import { readSession } from '$lib/server/cache/db';
import { likeTerm } from '$lib/server/store-paths';
import type { SearchResults } from '$lib/search';
import type { RequestHandler } from './$types';

const EMPTY: SearchResults = { caches: [], paths: [], users: [], groups: [] };

// The ⌘K palette's server half. Lives in the (app) group so the activation
// wall in hooks.server.ts covers it like any page. Scoped exactly like the
// pages it links to: browsable caches and their paths for everyone, people
// and groups for admins only.
export const GET: RequestHandler = async ({ url, platform, locals }) => {
	const db = platform?.env.ATTIC_DB;
	if (!db) throw error(500, 'Database binding unavailable');
	const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
	if (q.length < 2) return json(EMPTY);

	// Keystroke-driven (debounced client-side): keep it on a replica.
	const read = readSession(db);
	const like = likeTerm(q);
	// Never matches unless q could be the start of a nix-base32 hash
	// (alphabet excludes e, o, t, u).
	const hashLower = q.toLowerCase();
	const isHashPrefix = /^[0-9a-df-np-sv-z]{4,32}$/.test(hashLower);
	const isFullHash = isHashPrefix && hashLower.length === 32;
	const hashUpper = isHashPrefix
		? hashLower.slice(0, -1) + String.fromCharCode(hashLower.charCodeAt(hashLower.length - 1) + 1)
		: '';
	const isAdmin = locals.user!.role === 'admin';

	// Only the path search waits on the cache scope; people and groups don't.
	const scope = browsableCaches(locals, db, read);
	const [inScope, paths, users, groups] = await Promise.all([
		scope.then((s) => s.caches),
		scope.then(async ({ caches }) => {
			if (caches.length === 0) return [];
			const ids = JSON.stringify(caches.map((c) => c.id));
			type Row = { store_path: string; store_path_hash: string; cache_name: string };
			// Full 32-char hash: try indexed exact lookup first; fall back to
			// name LIKE only when no exact store-path hash matches.
			if (isFullHash) {
				const { results } = await read
					.prepare(
						`SELECT o.store_path, o.store_path_hash, c.name AS cache_name
						 FROM object o JOIN cache c ON c.id = o.cache_id
						 WHERE o.cache_id ${IN_IDS} AND o.store_path_hash = ?2
						 ORDER BY o.created_at DESC LIMIT 8`
					)
					.bind(ids, hashLower)
					.all<Row>();
				if (results.length > 0) return results;
			}
			// Split hash-prefix (indexed range on idx_object_cache_hash) from
			// name LIKE so an OR predicate never prevents the index lookup.
			if (isHashPrefix && !isFullHash) {
				const { results } = await read
					.prepare(
						`SELECT store_path, store_path_hash, cache_name FROM (
						   SELECT o.store_path, o.store_path_hash, c.name AS cache_name, o.created_at
						   FROM object o JOIN cache c ON c.id = o.cache_id
						   WHERE o.cache_id ${IN_IDS}
						     AND o.store_path_hash >= ?2 AND o.store_path_hash < ?3
						   UNION
						   SELECT o.store_path, o.store_path_hash, c.name AS cache_name, o.created_at
						   FROM object o JOIN cache c ON c.id = o.cache_id
						   WHERE o.cache_id ${IN_IDS}
						     AND substr(o.store_path, instr(o.store_path, o.store_path_hash) + 33)
						         LIKE ?4 ESCAPE '\\'
						 ) ORDER BY created_at DESC LIMIT 8`
					)
					.bind(ids, hashLower, hashUpper, like)
					.all<Row>();
				return results;
			}
			const { results } = await read
				.prepare(
					`SELECT o.store_path, o.store_path_hash, c.name AS cache_name
					 FROM object o JOIN cache c ON c.id = o.cache_id
					 WHERE o.cache_id ${IN_IDS}
					   AND substr(o.store_path, instr(o.store_path, o.store_path_hash) + 33)
					       LIKE ?2 ESCAPE '\\'
					 ORDER BY o.created_at DESC LIMIT 8`
				)
				.bind(ids, like)
				.all<Row>();
			return results;
		}),
		isAdmin
			? read
					.prepare(
						`SELECT id, name, email FROM user
						 WHERE name LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\'
						 ORDER BY name LIMIT 5`
					)
					.bind(like)
					.all<{ id: string; name: string; email: string }>()
					.then((r) => r.results)
			: [],
		isAdmin
			? read
					.prepare(
						`SELECT id, name FROM groups WHERE name LIKE ?1 ESCAPE '\\' ORDER BY name LIMIT 5`
					)
					.bind(like)
					.all<{ id: string; name: string }>()
					.then((r) => r.results)
			: []
	]);

	const needle = q.toLowerCase();
	return json({
		caches: inScope
			.filter((c) => c.name.toLowerCase().includes(needle))
			.slice(0, 5)
			.map((c) => ({ name: c.name, isPublic: c.is_public !== 0 })),
		paths: paths.map((p) => ({
			storePath: p.store_path,
			hash: p.store_path_hash,
			cache: p.cache_name
		})),
		users,
		groups
	} satisfies SearchResults);
};
