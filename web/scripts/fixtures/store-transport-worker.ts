import { serveLargeNarRange } from '../../src/lib/server/cache/nar-range';
// Native stream fixture for scripts/test-store-transport.mjs. No real bindings.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { readViaStore } from '../../src/lib/server/cache/store-transport';
import { readAll, type ExecutionContext } from '../../src/lib/server/cache/platform';
import { ReadCoalescer } from '../../src/lib/server/cache/read-coalescer';
import { serveTouch, touchViaStore } from '../../src/lib/server/cache/metadata';
import { GcPacer, pacedGcDatabase } from '../../src/lib/server/cache/gc-pacing';
import { batchCandidates } from '../../src/lib/server/cache/candidate-batch';
import { hedgedReplicaRead } from '../../src/lib/server/cache/read-hedge';
import type { D1Database } from '@cloudflare/workers-types';

const coalesced = new ReadCoalescer<number>();
let fills = 0;
let touchProbes = 0;
let touchWrites = 0;
let arrivals = 0;
const candidatePacer = new GcPacer();
const countedBindings = new WeakMap<D1Database, D1Database>();
const hedgeStarts: number[] = [];
let hedgeActive = 0,
	maxHedgeActive = 0,
	hedgeReplicasPending = 0;
const touchEnv = {
	CACHE_BASE_URL: 'https://cache.test',
	ATTIC_DB: {
		prepare: () => {
			const statement = {
				bind: () => statement,
				all: async () => {
					touchProbes++;
					await new Promise((resolve) => timeout(resolve, 1_200));
					return { results: [{}], meta: {} };
				},
				run: async () => {
					touchWrites++;
					return { meta: {} };
				}
			};
			return statement;
		}
	}
} as unknown as App.Platform['env'];

export class TouchStore extends WorkerEntrypoint {
	async fetch(request: Request) {
		try {
			if (new URL(request.url).pathname.endsWith('/late-origin'))
				await new Promise((resolve) => timeout(resolve, 1_200));
			return await serveTouch(touchEnv, 1, 'hash', request);
		} catch {
			return new Response('touch deferred', { status: 503 });
		}
	}
}

let timers = 0;
let batchReads = 0;
let collectedBytes = 0;
let readConfig: { min: number; capacity: number } | undefined;
let cancelled = false;
let headersSeen: unknown;
let diagnostic: Record<string, unknown> | undefined;
const errorLog = console.error;
console.error = (entry, ...args) => {
	try {
		const event = JSON.parse(entry);
		if (event.event === 'nimbus.store_transport') diagnostic = event;
	} catch {
		/* Runtime errors need not be JSON. */
	}
	errorLog(entry, ...args);
};
const activeTimers = new Set<ReturnType<typeof setTimeout>>();
const timeout = globalThis.setTimeout;
const clear = globalThis.clearTimeout;
globalThis.setTimeout = ((fn, ms, ...args) => {
	timers++;
	const id = timeout(() => {
		activeTimers.delete(id);
		fn(...args);
	}, ms);
	activeTimers.add(id);
	return id;
}) as typeof setTimeout;
globalThis.clearTimeout = ((id) => {
	activeTimers.delete(id);
	clear(id);
}) as typeof clearTimeout;

const prototype = ReadableStreamBYOBReader.prototype as ReadableStreamBYOBReader & {
	readAtLeast(min: number, view: Uint8Array): Promise<ReadableStreamReadResult<Uint8Array>>;
};
const readAtLeast = prototype.readAtLeast;
prototype.readAtLeast = function (min, view) {
	batchReads++;
	readConfig = { min, capacity: view.byteLength };
	return readAtLeast.call(this, min, view);
};

export default {
	async fetch(request: Request, env: App.Platform['env'], ctx: ExecutionContext) {
		const url = new URL(request.url);
		if (url.pathname === '/large-range') {
			const chunkSize = 200 * 1024 * 1024;
			const fakeEnv = {
				CACHE_BASE_URL: 'https://cache.test',
				CACHE_BUCKET: {
					get: async (key: string, options: { range: { offset: number; length: number } }) => ({
						size: chunkSize,
						body: new Response(new Uint8Array(options.range.length).fill(Number(key))).body
					})
				}
			} as unknown as App.Platform['env'];
			const fakeCtx = {
				waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p),
				exports: {
					CachedStore: {
						fetch: async () =>
							Response.json({
								nar: { num_chunks: 3 },
								chunks: [1, 2, 3].map((id) => ({
									file_size: chunkSize,
									remote_file: JSON.stringify({ key: String(id) })
								}))
							})
					}
				}
			} as unknown as ExecutionContext;
			return (
				(await serveLargeNarRange(request, fakeEnv, fakeCtx, 'fixture')) ??
				new Response('not a range', { status: 500 })
			);
		}
		if (url.pathname === '/candidate-setup') {
			const db = env.ATTIC_DB;
			await db.exec(
				'CREATE TABLE cache (id INTEGER PRIMARY KEY, name TEXT, priority INTEGER, is_public INTEGER, deleted_at TEXT)'
			);
			await db.exec('CREATE TABLE object (cache_id INTEGER, store_path_hash TEXT)');
			await db.exec("INSERT INTO cache VALUES (1,'public',40,1,NULL),(2,'private',40,0,NULL)");
			await db.batch(
				Array.from({ length: 24 }, (_, i) =>
					db.prepare('INSERT INTO object VALUES (?,?)').bind((i % 2) + 1, String(i))
				)
			);
			return Response.json(true);
		}
		if (url.pathname === '/candidate-count') return Response.json(candidatePacer.totals.statements);
		if (url.pathname === '/candidate') {
			// Align arrivals without sharing request-owned promises. This tests
			// batching efficiency independently of the host HTTP scheduler.
			arrivals++;
			const deadline = Date.now() + 3000;
			while (arrivals < 24 && Date.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 1));
			let db = countedBindings.get(env.ATTIC_DB);
			if (!db) {
				db = pacedGcDatabase(env.ATTIC_DB, candidatePacer);
				countedBindings.set(env.ATTIC_DB, db);
			}
			const rows = await batchCandidates(
				db,
				url.searchParams.get('hash')!,
				ctx as unknown as ExecutionContext
			);
			return Response.json(rows.map((row) => row.id));
		}
		if (url.pathname === '/gc-pacing') {
			const pacer = new GcPacer();
			const db = pacedGcDatabase(env.ATTIC_DB, pacer);
			await db.exec('CREATE TABLE gc_fixture (id INTEGER PRIMARY KEY, n INTEGER)');
			await db.batch([
				db.prepare('INSERT INTO gc_fixture VALUES (?1,?2)').bind(1, 7),
				db.prepare('UPDATE gc_fixture SET n=n+1 WHERE id=?1').bind(1)
			]);
			const n = await db
				.withSession('first-primary')
				.prepare('SELECT n FROM gc_fixture')
				.first('n');
			return Response.json({ n, statements: pacer.totals.statements });
		}
		if (url.pathname === '/touch-stats') return Response.json({ touchProbes, touchWrites });
		if (url.pathname === '/slow-touch') {
			const store = (
				ctx.exports as unknown as { TouchStore: { fetch(r: Request): Promise<Response> } }
			).TouchStore;
			try {
				await touchViaStore(
					touchEnv,
					{
						exports: {
							CachedStore: {
								fetch: (r: Request) => {
									// Keep the actual loopback alive and deliberately ignore the
									// gateway abort: only the stamped deadline can stop late work.
									const pending = store.fetch(new Request(r.url, { headers: r.headers }));
									ctx.waitUntil(pending.then(() => {}));
									return pending;
								}
							}
						}
					} as unknown as ExecutionContext,
					1,
					url.searchParams.has('late') ? 'late-origin' : 'slow-probe'
				);
				return new Response('touched');
			} catch {
				return new Response('deferred', { status: 503 });
			}
		}
		if (url.pathname === '/hedge-stats')
			return Response.json({
				starts: hedgeStarts,
				maxActive: maxHedgeActive,
				pendingReplicas: hedgeReplicasPending
			});
		if (url.pathname === '/hedged-read') {
			const primary = {} as D1Database,
				replica = {} as D1Database;
			const source = {
				withSession: (constraint: string) => (constraint === 'first-primary' ? primary : replica)
			} as unknown as D1Database;
			const value = await hedgedReplicaRead(
				source,
				ctx as unknown as ExecutionContext,
				async (session) => {
					if (session !== primary) {
						hedgeReplicasPending++;
						try {
							await new Promise((resolve) => setTimeout(resolve, 3000));
							return 'replica';
						} finally {
							hedgeReplicasPending--;
						}
					}
					hedgeStarts.push(Date.now());
					maxHedgeActive = Math.max(maxHedgeActive, ++hedgeActive);
					try {
						await Promise.resolve();
						return 'primary';
					} finally {
						hedgeActive--;
					}
				}
			);
			return Response.json({ value });
		}
		if (url.pathname === '/abandon-fill') {
			void coalesced.get('abandoned', () => new Promise<number>(() => {}));
			return new Response('registered');
		}
		if (url.pathname === '/recover-fill') {
			return readViaStore(
				{
					exports: { CachedStore: { fetch: async () => new Response(null, { status: 502 }) } }
				} as unknown as ExecutionContext,
				request,
				async () => Response.json({ value: await coalesced.get('abandoned', async () => 42) })
			);
		}
		if (url.pathname === '/coalesced-read') {
			try {
				const value = await coalesced.get(url.searchParams.get('key') ?? 'path', async () => {
					const value = ++fills;
					await new Promise((resolve) => setTimeout(resolve, 250));
					if (url.searchParams.has('fail')) throw new Error('fixture storage overloaded');
					return value;
				});
				return Response.json({ value });
			} catch {
				return new Response('storage overloaded', { status: 503 });
			}
		}
		if (url.pathname === '/stats')
			return Response.json({
				timers,
				batchReads,
				collectedBytes,
				readConfig,
				activeTimers: activeTimers.size,
				cancelled,
				headersSeen,
				diagnostic
			});
		timers = batchReads = 0;
		collectedBytes = 0;
		readConfig = undefined;
		cancelled = false;
		headersSeen = undefined;
		diagnostic = undefined;
		const size = Number(url.searchParams.get('size'));
		const mode = url.searchParams.get('mode');
		const sourceSize = mode === 'truncated' ? size - 1 : size;
		const { readable, writable } = new FixedLengthStream(sourceSize);
		const writer = writable.getWriter();
		void writer.closed.catch(() => {
			cancelled = true;
		});
		ctx.waitUntil(
			(async () => {
				try {
					const fragment = new Uint8Array(4096).fill(42);
					for (let offset = 0; offset < sourceSize; offset += fragment.length) {
						if (offset === 65536 && mode === 'error')
							throw new Error('fixture source disconnected');
						if (offset === 65536 && mode === 'stall') {
							await new Promise<void>((resolve) => {
								const id = timeout(resolve, 60_000);
								void writer.closed.catch(() => {
									clear(id);
									resolve();
								});
							});
						}
						await writer.write(
							fragment.subarray(0, Math.min(fragment.length, sourceSize - offset))
						);
					}
					await writer.close();
				} catch (error) {
					await writer.abort(error).catch(() => {});
				}
			})()
		);
		if (mode?.startsWith('collect')) {
			const hint = Number(url.searchParams.get('hint') ?? size);
			const limit = Number(url.searchParams.get('limit') ?? size + 10);
			const bytes = await readAll(readable, limit, hint, {
				batch: mode !== 'collect-plain',
				onProgress: (bytes) => {
					collectedBytes = bytes;
				}
			});
			return bytes ? new Response(bytes) : new Response('oversized', { status: 413 });
		}
		const headers = new Headers({ 'Content-Length': String(size) });
		if (mode === 'range') headers.set('Content-Range', `bytes 0-${size - 1}/${size + 1}`);
		const response = new Response(readable, { status: mode === 'range' ? 206 : 200, headers });
		if (mode === 'native') return response;
		const guarded = await readViaStore(
			{
				exports: {
					CachedStore: {
						fetch: async (r: Request) => {
							r.signal.addEventListener(
								'abort',
								() => {
									cancelled = true;
									void writer.abort(r.signal.reason).catch(() => {});
								},
								{ once: true }
							);
							return response;
						}
					}
				}
			} as unknown as ExecutionContext,
			request,
			async () => {
				throw new Error('unexpected uncached fallback');
			}
		);
		headersSeen = Object.fromEntries(guarded.headers);
		return guarded;
	}
};
