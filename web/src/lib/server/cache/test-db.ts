import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';

/** Real SQLite SQL semantics, not a simulation of D1 replication or workerd.
 * `admin` also applies the drizzle (admin-table) migrations. */
export function testDatabase({ admin = false }: { admin?: boolean } = {}) {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec(readFileSync(new URL('../../../../schema/schema.sql', import.meta.url), 'utf8'));
	if (admin) {
		const dir = new URL('../../../../drizzle/', import.meta.url);
		for (const file of readdirSync(dir)
			.filter((f) => f.endsWith('.sql'))
			.sort()) {
			sqlite.exec(
				readFileSync(new URL(file, dir), 'utf8').replaceAll('--> statement-breakpoint', '')
			);
		}
	}
	const totalChanges = () => Number(sqlite.prepare('SELECT total_changes() AS n').get()!.n);
	const prepare = (sql: string) => {
		let values: SQLInputValue[] = [];
		const rows = (arrays = false) => {
			const query = sqlite.prepare(sql);
			if (arrays) query.setReturnArrays(true);
			// Cache SQL uses ?1; Drizzle uses anonymous ? placeholders.
			return /\?\d+/.test(sql)
				? query.all(Object.fromEntries(values.map((v, i) => [String(i + 1), v])))
				: query.all(...values);
		};
		const stmt = {
			bind(...params: SQLInputValue[]) {
				values = params;
				return stmt;
			},
			execute() {
				const before = totalChanges();
				const results = rows();
				return {
					results,
					success: true,
					meta: {
						changes: totalChanges() - before,
						last_row_id: Number(sqlite.prepare('SELECT last_insert_rowid() AS id').get()!.id)
					}
				};
			},
			async raw() {
				return rows(true);
			},
			async all() {
				return stmt.execute();
			},
			async first() {
				return (await stmt.all()).results[0] ?? null;
			},
			async run() {
				return stmt.all();
			}
		};
		return stmt;
	};
	const binding = {
		prepare,
		async exec(sql: string) {
			sqlite.exec(sql);
			return { count: 1, duration: 0 };
		},
		withSession() {
			return binding;
		},
		async batch(stmts: ReturnType<typeof prepare>[]) {
			sqlite.exec('BEGIN');
			try {
				const results = [];
				for (const stmt of stmts) results.push(stmt.execute());
				sqlite.exec('COMMIT');
				return results;
			} catch (e) {
				sqlite.exec('ROLLBACK');
				throw e;
			}
		}
	};
	/** Admin-table user row (requires `admin`). */
	const seedUser = (id: string, status = 'active', role = 'member') => {
		const now = Math.floor(Date.now() / 1000);
		sqlite
			.prepare(
				`INSERT INTO user (id, name, email, emailVerified, role, is_owner, status, createdAt, updatedAt)
				 VALUES (?, ?, ?, 0, ?, 0, ?, ?, ?)`
			)
			.run(id, id, `${id}@example.test`, role, status, now, now);
	};
	return { sqlite, db: binding as unknown as D1Database, totalChanges, seedUser };
}

/** Fault `batch` the way a committed transaction with a lost response looks
 * to the caller: it commits, then throws a transient error on the calls
 * `lose` selects (1-based), which the D1 retry wrapper would replay. */
export function loseBatchResponses(db: D1Database, lose: (call: number) => boolean = () => true) {
	const batch = db.batch.bind(db);
	let calls = 0;
	return vi.spyOn(db, 'batch').mockImplementation(async (stmts) => {
		const result = await batch(stmts);
		if (lose(++calls)) throw new Error('D1_ERROR: Network connection lost.');
		return result;
	});
}

/** Node has no crypto.DigestStream; streaming uploads and CDC completion
 * hash through it. Restored by vi.unstubAllGlobals / the test's afterEach. */
export function stubDigestStream(): void {
	class DigestStream extends WritableStream<BufferSource> {
		digest: Promise<ArrayBuffer>;
		constructor() {
			const hash = createHash('sha256');
			let resolve!: (value: ArrayBuffer) => void;
			const digest = new Promise<ArrayBuffer>((r) => {
				resolve = r;
			});
			super({
				write: (value) => {
					hash.update(new Uint8Array(value as ArrayBuffer));
				},
				close: () => {
					resolve(Uint8Array.from(hash.digest()).buffer);
				}
			});
			this.digest = digest;
		}
	}
	vi.stubGlobal('crypto', {
		subtle: crypto.subtle,
		randomUUID: crypto.randomUUID.bind(crypto),
		DigestStream
	});
}

/** Map-backed stand-in for the R2 binding; every method is a spy. */
export function memoryBucket(objects = new Map<string, Uint8Array>()) {
	const bucket = {
		put: vi.fn(async (key: string, data: Uint8Array) => {
			objects.set(key, new Uint8Array(data));
			return {};
		}),
		get: vi.fn(async (key: string) => {
			const bytes = objects.get(key);
			if (!bytes) return null;
			return {
				body: new Response(new Uint8Array(bytes)).body,
				size: bytes.length,
				json: async () => JSON.parse(new TextDecoder().decode(bytes))
			};
		}),
		head: vi.fn(async (key: string) => (objects.has(key) ? {} : null)),
		delete: vi.fn(async (keys: string | string[]) => {
			for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
		}),
		list: vi.fn(async ({ prefix = '', limit = 1000 }: { prefix?: string; limit?: number }) => ({
			objects: [...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.slice(0, limit)
				.map((key) => ({ key }))
		}))
	};
	return { objects, bucket };
}

/** The compression module without wasm: identity zstd, sha256 hashes, one
 * memory slot. `vi.mock('./compression', fakeCompression)`. */
export async function fakeCompression() {
	const { Semaphore, withSlot } = await import('./platform');
	const wasmMemorySlots = new Semaphore(1);
	const digest = async (data: Uint8Array) =>
		Buffer.from(await crypto.subtle.digest('SHA-256', data as BufferSource)).toString('hex');
	return {
		wasmMemorySlots,
		withWasmSlot: <T>(fn: () => Promise<T> | T) => withSlot(wasmMemorySlots, fn),
		initZstd: async () => {},
		zstdDecompress: (data: Uint8Array) => data,
		zstdDecompressWith: async <T>(
			data: Uint8Array,
			_maxSize: number,
			fn: (raw: Uint8Array) => Promise<T> | T
		) => fn(data),
		compressRawBytes: async (data: Uint8Array) => data,
		extensionFor: () => '.zst',
		uploadCompressionFor: () => 'zstd',
		compressBuffer: async (data: Uint8Array) => ({
			data,
			narHash: await digest(data),
			narSize: data.length,
			fileHash: await digest(data),
			fileSize: data.length
		})
	};
}

/** Deterministic PRNG for randomized equivalence tests, so a failure
 *  reproduces from its seed. */
export function mulberry32(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
