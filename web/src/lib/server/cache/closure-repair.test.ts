import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import { testDatabase } from './test-db';

vi.mock('./compression', async () => (await import('./test-db')).fakeCompression());

import { uncoveredReferences } from './closure-repair';
import { pruneUpstreamChecks, syncObjectRefs } from './gc';
import { handleCacheApi } from './router';
import { clearUpstreamsMemo, type Upstream } from './missing-paths';

const hash = (i: number) => String(i).padStart(32, '0');
const name = (i: number) => `${hash(i)}-path`;
const old = new Date(Date.now() - 7 * 86400_000).toISOString();

function fixture() {
	const f = testDatabase();
	f.sqlite.exec(`
		INSERT INTO cache (id, name, keypair, created_at) VALUES (1, 'one', 'k', '${old}'), (2, 'two', 'k', '${old}');
		INSERT INTO nar (id, state, nar_hash, nar_size, created_at) VALUES (1, 'V', 'n', 1, '${old}');
	`);
	const object = (i: number, refs: number[], cache = 1, at = old) => {
		f.sqlite
			.prepare(
				`INSERT INTO object (cache_id, nar_id, store_path_hash, store_path, refs, created_at)
			VALUES (?, 1, ?, ?, ?, ?)`
			)
			.run(cache, hash(i), `/nix/store/${name(i)}`, JSON.stringify(refs.map(name)), at);
	};
	return { ...f, object };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	clearUpstreamsMemo();
});

describe('closure recovery', () => {
	it('pages unique dependency names and sees a repair before the next ref sync', async () => {
		const f = fixture();
		const refs = Array.from({ length: 103 }, (_, i) => i + 1);
		f.object(500, refs);
		f.object(501, [1]);
		await syncObjectRefs(f.db);
		const first = await uncoveredReferences(f.db, 1, []);
		expect(first.references).toHaveLength(100);
		expect(first.references[0]).toEqual({
			hash: hash(1),
			store_path: `/nix/store/${name(1)}`,
			referrers: 2
		});
		expect(first.next_cursor).toBe(hash(100));
		const second = await uncoveredReferences(f.db, 1, [], first.next_cursor!);
		expect(second.references.map((r) => r.hash)).toEqual([hash(101), hash(102), hash(103)]);
		expect(second.next_cursor).toBeNull();
		f.object(1, []);
		expect((await uncoveredReferences(f.db, 1, [])).references[0].hash).toBe(hash(2));
		f.sqlite.close();
	});

	it('respects upstream TTL, cache scope, push grace, and detached parents', async () => {
		const f = fixture();
		f.object(500, [1, 2, 3, 4]);
		f.object(2, [], 2); // Another private cache does not cover cache one.
		f.object(501, [5], 1, new Date().toISOString());
		f.object(502, [6]);
		f.sqlite.exec(`UPDATE object SET detached_at = '${old}' WHERE store_path_hash = '${hash(502)}';
			INSERT INTO upstream (id, url, public_key, ttl, created_at) VALUES (1, 'https://up.test', 'k', 86400, '${old}'), (2, 'https://off.test', 'k', 86400, '${old}');`);
		const verdict = f.sqlite.prepare('INSERT INTO upstream_check VALUES (?, ?, 1, ?)');
		verdict.run(1, hash(1), new Date().toISOString());
		verdict.run(1, hash(3), old); // Expired coverage must be rechecked.
		verdict.run(2, hash(4), new Date().toISOString()); // Disabled for this cache.
		await syncObjectRefs(f.db);
		const upstream = { id: 1, ttl: 86400 } as Upstream;
		expect((await uncoveredReferences(f.db, 1, [upstream])).references.map((r) => r.hash)).toEqual([
			hash(2),
			hash(3),
			hash(4)
		]);
		f.sqlite.close();
	});

	it('requires pull and push authority and rejects malformed pagination cursors', async () => {
		const f = fixture();
		f.object(500, [1]);
		await syncObjectRefs(f.db);
		const key = new TextEncoder().encode('closure-repair-test');
		const env = {
			ATTIC_DB: f.db,
			JWT_HS256_SECRET_BASE64: Buffer.from(key).toString('base64')
		} as App.Platform['env'];
		const call = async (bits: Record<string, number>, suffix = '') => {
			const token = await new SignJWT({ 'https://jwt.attic.rs/v1': { caches: { one: bits } } })
				.setProtectedHeader({ alg: 'HS256' })
				.setExpirationTime('1h')
				.sign(key);
			return handleCacheApi(
				new Request(`https://cache.test/_api/v1/cache-integrity/one${suffix}`, {
					headers: { Authorization: `Bearer ${token}` }
				}),
				env
			);
		};
		expect((await call({ r: 1 })).status).toBe(403);
		expect((await call({ w: 1 })).status).toBe(403);
		expect((await call({ r: 1, w: 1 }, '?after=bad')).status).toBe(400);
		const good = await call({ r: 1, w: 1 });
		expect(good.status).toBe(200);
		expect(((await good.json()) as { references: unknown[] }).references).toHaveLength(1);
		f.sqlite.close();
	});
});

it('GC retains positive verdicts through the upstream TTL and prunes obsolete rows', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-10-19T03:00:00Z'));
	const f = fixture();
	f.sqlite.exec(`INSERT INTO upstream (id, url, public_key, ttl, created_at) VALUES
		(1, 'https://archive.test', 'k', 31536000, '${old}'),
		(2, 'https://volatile.test', 'k', 86400, '${old}');`);
	const verdict = f.sqlite.prepare('INSERT INTO upstream_check VALUES (?, ?, ?, ?)');
	const daysAgo = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
	verdict.run(1, hash(1), 1, daysAgo(100)); // Was pruned 265 days too early.
	verdict.run(1, hash(2), 2, daysAgo(100));
	verdict.run(1, hash(3), 1, daysAgo(366));
	verdict.run(2, hash(4), 1, daysAgo(100));
	verdict.run(2, hash(5), 1, daysAgo(10)); // Keep the 90-day floor for short TTLs.
	verdict.run(1, hash(6), 0, daysAgo(2));
	verdict.run(1, hash(7), 0, daysAgo(0.5));
	await pruneUpstreamChecks(f.db);
	expect(
		f.sqlite
			.prepare('SELECT store_path_hash FROM upstream_check ORDER BY store_path_hash')
			.all()
			.map((r) => r.store_path_hash)
	).toEqual([hash(1), hash(2), hash(5), hash(7)]);
	f.sqlite.close();
});

it('bounds an empty covered window and preserves a later missing reference cursor', async () => {
	const f = fixture();
	const refs = Array.from({ length: 514 }, (_, i) => i + 1);
	f.object(1000, refs);
	for (let i = 1; i <= 513; i++) f.object(i, []);
	await syncObjectRefs(f.db);
	const first = await uncoveredReferences(f.db, 1, []);
	expect(first.references).toEqual([]);
	expect(first.scanned_hashes).toBe(512);
	expect(first.next_cursor).toBe(hash(512));
	const next = await uncoveredReferences(f.db, 1, [], first.next_cursor!);
	expect(next.references.map((r) => r.hash)).toEqual([hash(514)]);
	expect(next.next_cursor).toBeNull();
	f.sqlite.close();
});

it('short-circuits an empty cache without scanning a large sibling cache', async () => {
	const f = fixture();
	const refs = Array.from({ length: 600 }, (_, i) => i + 1);
	f.object(1000, refs, 1);
	await syncObjectRefs(f.db);
	const queries: string[] = [];
	const prepare = f.db.prepare.bind(f.db);
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		queries.push(sql);
		return prepare(sql);
	});
	// Cache 2 has zero objects; it must complete immediately without touching object_ref.
	const result = await uncoveredReferences(f.db, 2, [], '', 10, { preferCacheLocal: true });
	expect(result).toEqual({ references: [], next_cursor: null, scanned_hashes: 0 });
	expect(queries.some((q) => q.includes('distinct_refs'))).toBe(false);
	f.sqlite.close();
});

it('scans a small cache locally without traversing a large sibling cache keyspace', async () => {
	const f = fixture();
	// Sibling cache 1 has 600 distinct refs that sort before cache 2's single missing ref.
	const siblingRefs = Array.from({ length: 600 }, (_, i) => i + 1);
	f.object(1000, siblingRefs, 1);
	f.object(2000, [999], 2);
	await syncObjectRefs(f.db);
	const queries: string[] = [];
	const prepare = f.db.prepare.bind(f.db);
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		queries.push(sql);
		return prepare(sql);
	});
	const result = await uncoveredReferences(f.db, 2, [], '', 10, { preferCacheLocal: true });
	expect(result.references.map((r) => r.hash)).toEqual([hash(999)]);
	expect(result.next_cursor).toBeNull();
	expect(result.scanned_hashes).toBe(1);
	expect(queries.some((q) => q.includes('distinct_refs'))).toBe(false);
	f.sqlite.close();
});

it('counts scanned_hashes only through the committed cursor when a window paginates early', async () => {
	const f = fixture();
	const refs = Array.from({ length: 30 }, (_, i) => i + 1);
	f.object(1000, refs, 1);
	await syncObjectRefs(f.db);
	const page = await uncoveredReferences(f.db, 1, [], '', 10);
	expect(page.references).toHaveLength(10);
	expect(page.next_cursor).toBe(hash(10));
	expect(page.scanned_hashes).toBe(10);
	f.sqlite.close();
});

it('falls back to the global window when a cache exceeds the local object or edge budget', async () => {
	// Object-count overflow (> 2048 qualifying objects)
	const f1 = fixture();
	f1.sqlite.exec('BEGIN');
	const insertObj = f1.sqlite.prepare(
		'INSERT INTO object (cache_id, nar_id, store_path_hash, store_path, refs, created_at) VALUES (1, 1, ?, ?, ?, ?)'
	);
	for (let i = 1; i <= 2049; i++) {
		insertObj.run(
			hash(i),
			`/nix/store/${name(i)}`,
			i === 1 ? JSON.stringify([name(9999)]) : '[]',
			old
		);
	}
	f1.sqlite.prepare('INSERT INTO object_ref (object_id, ref_hash) VALUES (1, ?)').run(hash(9999));
	f1.sqlite.exec('COMMIT');
	const q1: string[] = [];
	const p1 = f1.db.prepare.bind(f1.db);
	vi.spyOn(f1.db, 'prepare').mockImplementation((sql) => {
		q1.push(sql);
		return p1(sql);
	});
	const r1 = await uncoveredReferences(f1.db, 1, [], '', 10, { preferCacheLocal: true });
	expect(r1.references.map((r) => r.hash)).toEqual([hash(9999)]);
	expect(q1.some((q) => q.includes('distinct_refs'))).toBe(true);
	f1.sqlite.close();

	// Edge-count overflow (> 16384 unresolved edges on a single object)
	const f2 = fixture();
	f2.object(
		20000,
		Array.from({ length: 10 }, (_, i) => i + 1),
		1
	);
	f2.sqlite.exec('BEGIN');
	const insertEdge = f2.sqlite.prepare(
		'INSERT INTO object_ref (object_id, ref_hash) VALUES (1, ?)'
	);
	for (let i = 1; i <= 16385; i++) insertEdge.run(hash(i));
	f2.sqlite.exec('COMMIT');
	const q2: string[] = [];
	const p2 = f2.db.prepare.bind(f2.db);
	vi.spyOn(f2.db, 'prepare').mockImplementation((sql) => {
		q2.push(sql);
		return p2(sql);
	});
	const r2 = await uncoveredReferences(f2.db, 1, [], '', 10, { preferCacheLocal: true });
	expect(r2.references).toHaveLength(10);
	expect(q2.some((q) => q.includes('distinct_refs'))).toBe(true);
	f2.sqlite.close();
});
