import { afterEach, describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import { findCacheCached, invalidateCacheRow } from './cache-lookup';
import type { CacheRow } from './db';

const ROW: CacheRow = {
	id: 1,
	name: 'demo',
	keypair: 'demo-1:abc',
	is_public: 1,
	store_dir: '/nix/store',
	priority: 40,
	upstream_cache_key_names: '[]',
	compression: 'zstd',
	retention_period: null,
	retention_max_bytes: null,
	purge_broken_after_days: null
};

/**
 * Minimal D1 stub exercising only the prepare().bind().first() chain findCache
 * uses, counting how many times a row is actually read so the memo's effect is
 * observable. `row` is returned for any lookup; the memo keys on the name
 * argument, so tests distinguish entries by passing different names.
 */
function fakeDb(row: CacheRow | null): { db: D1Database; reads: () => number } {
	let reads = 0;
	const db = {
		prepare: () => ({
			bind: () => ({
				all: async () => {
					reads++;
					return { results: row ? [row] : [] };
				}
			})
		})
	} as unknown as D1Database;
	return { db, reads: () => reads };
}

describe('findCacheCached', () => {
	it('guards cold cache names before D1, but does not charge memo hits', async () => {
		const { db, reads } = fakeDb(ROW);
		const refuse = vi.fn(async () => {
			throw new Error('budget exhausted');
		});
		await expect(findCacheCached(db, 'guarded', undefined, refuse)).rejects.toThrow(
			'budget exhausted'
		);
		expect(reads()).toBe(0);
		await findCacheCached(db, 'guarded');
		await expect(findCacheCached(db, 'guarded', undefined, refuse)).resolves.toEqual(ROW);
		expect(reads()).toBe(1);
		expect(refuse).toHaveBeenCalledOnce();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		invalidateCacheRow();
	});

	it('reports slow fresh lookups without serving an expired visibility row', async () => {
		vi.useFakeTimers();
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const all = vi
			.fn()
			.mockResolvedValueOnce({ results: [ROW] })
			.mockImplementationOnce(async () => {
				await new Promise((resolve) => setTimeout(resolve, 700));
				return { results: [] };
			});
		const db = { prepare: () => ({ bind: () => ({ all }) }) } as unknown as D1Database;
		expect(await findCacheCached(db, 'visibility')).toEqual(ROW);
		vi.advanceTimersByTime(30_001);
		const pending = findCacheCached(db, 'visibility');
		await vi.advanceTimersByTimeAsync(700);
		expect(await pending).toBeNull();
		expect(all).toHaveBeenCalledTimes(2);
		expect(log).toHaveBeenCalledWith(
			JSON.stringify({
				event: 'nimbus.cache_lookup',
				cache: 'visibility',
				loaded: true,
				outcome: 'missing',
				ms: 700
			})
		);
	});

	it('reads once, then serves the memo within the TTL', async () => {
		vi.useFakeTimers();
		const { db, reads } = fakeDb(ROW);
		expect((await findCacheCached(db, 'hit'))?.id).toBe(1);
		expect(await findCacheCached(db, 'hit')).toBeTruthy();
		expect(reads()).toBe(1);
		// Just under the 30s TTL still hits the memo.
		vi.advanceTimersByTime(20_000);
		await findCacheCached(db, 'hit');
		expect(reads()).toBe(1);
		// Past the TTL re-reads.
		vi.advanceTimersByTime(11_000);
		await findCacheCached(db, 'hit');
		expect(reads()).toBe(2);
	});

	it('invalidateCacheRow forces a fresh read', async () => {
		const { db, reads } = fakeDb(ROW);
		await findCacheCached(db, 'inv');
		await findCacheCached(db, 'inv');
		expect(reads()).toBe(1);
		invalidateCacheRow('inv');
		await findCacheCached(db, 'inv');
		expect(reads()).toBe(2);
	});

	it('remembers a miss only briefly so create-then-serve resolves fast', async () => {
		vi.useFakeTimers();
		const { db, reads } = fakeDb(null);
		expect(await findCacheCached(db, 'gone')).toBeNull();
		await findCacheCached(db, 'gone');
		expect(reads()).toBe(1);
		// Miss TTL is 5s — shorter than the hit TTL.
		vi.advanceTimersByTime(6_000);
		await findCacheCached(db, 'gone');
		expect(reads()).toBe(2);
	});
});

describe('background visibility refresh', () => {
	afterEach(() => {
		vi.useRealTimers();
		invalidateCacheRow();
	});
	it.each(['refresh', 'invalidate', 'expire', 'fail'])(
		'preserves visibility deadlines on %s',
		async (mode) => {
			vi.useFakeTimers();
			const tasks: Promise<unknown>[] = [];
			const ctx = {
				waitUntil: (task: Promise<unknown>) => tasks.push(task)
			} as unknown as App.Platform['ctx'];
			const fresh = { ...ROW, is_public: 0 };
			const all = vi
				.fn()
				.mockResolvedValueOnce({ results: [ROW] })
				.mockImplementationOnce(async () => {
					await new Promise((r) => setTimeout(r, 100));
					if (mode === 'fail') throw new Error('unavailable');
					return { results: [fresh] };
				})
				.mockResolvedValue({ results: [] });
			const db = { prepare: () => ({ bind: () => ({ all }) }) } as unknown as D1Database;
			const read = () => findCacheCached(db, 'demo', ctx);
			await read();
			vi.advanceTimersByTime(mode === 'expire' ? 29999 : 25000);
			expect(await read()).toEqual(ROW);
			expect(await read()).toEqual(ROW);
			expect(tasks).toHaveLength(1);
			if (mode === 'invalidate') invalidateCacheRow('demo');
			await vi.advanceTimersByTimeAsync(100);
			await Promise.all(tasks);
			if (mode === 'fail') {
				expect(await read()).toEqual(ROW);
				vi.advanceTimersByTime(5000);
			}
			expect(await read()).toEqual(mode === 'refresh' ? fresh : null);
			expect(all).toHaveBeenCalledTimes(mode === 'refresh' ? 2 : 3);
		}
	);
});
