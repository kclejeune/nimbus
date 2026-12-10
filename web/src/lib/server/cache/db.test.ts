import { describe, expect, it } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import { cachesHoldingChunks } from './db';

/** Minimal D1 stub for the prepare().bind() + batch() chain, echoing every
 * bound json_each hash back as existing and recording how statements were batched. */
function fakeDb() {
	const batchCalls: number[] = [];
	const db = {
		prepare: (sql: string) => ({
			bind: (...params: unknown[]) => ({ sql, params })
		}),
		batch: async (stmts: { params: unknown[] }[]) => {
			batchCalls.push(stmts.length);
			return stmts.map((s) => ({
				// params[0] is the compression; params[1] is the JSON array of hashes.
				results: (JSON.parse(s.params[1] as string) as string[]).map((chunk_hash) => ({
					chunk_hash,
					name: 'cache',
					is_public: 0
				}))
			}));
		}
	} as unknown as D1Database;
	return { db, batchCalls };
}

describe('cachesHoldingChunks', () => {
	it('windows json_each lists and sends them in one batch round-trip', async () => {
		const hashes = Array.from({ length: 1001 }, (_, i) => `sha256:${i}`);
		const { db, batchCalls } = fakeDb();
		const existing = await cachesHoldingChunks(db, hashes, 'zstd');
		expect(existing.size).toBe(hashes.length);
		expect(existing.get('sha256:0')).toEqual([{ name: 'cache', is_public: 0 }]);
		expect(existing.has('sha256:1000')).toBe(true);
		// Three json_each windows (500 + 500 + 1), one db.batch call.
		expect(batchCalls).toEqual([3]);
	});

	it('returns an empty map for no hashes without touching the db', async () => {
		const { db, batchCalls } = fakeDb();
		expect((await cachesHoldingChunks(db, [], 'zstd')).size).toBe(0);
		expect(batchCalls).toEqual([]);
	});
});
