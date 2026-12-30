import { afterEach, describe, expect, it, vi } from 'vitest';
import { narStoreUrl, serveStore } from './store';
import { testDatabase } from './test-db';
import {
	createNar,
	createObject,
	insertChunkRefStmt,
	dbRun,
	publishChunk,
	releaseChunkLocksById,
	stageChunk
} from './db';
import { AdmissionError, CLIENT_IP_HEADER } from './admission';
import { newFixedLengthStream } from './platform';

// The actual Workers primitive is exercised separately in workerd. Node's
// streams still let these tests cover pump errors and the caching policy.
vi.mock('./platform', async (importOriginal) => ({
	...(await importOriginal<typeof import('./platform')>()),
	newFixedLengthStream: vi.fn(() => new TransformStream<Uint8Array, Uint8Array>())
}));

describe('store hardening', () => {
	const fixture = testDatabase();
	afterEach(() => {
		vi.clearAllMocks();
		fixture.sqlite.exec(
			'DELETE FROM object; DELETE FROM chunkref; DELETE FROM nar; DELETE FROM chunk; DELETE FROM cache'
		);
	});
	it('folds extension and query aliases without sharing private cache scopes or colliding codecs', () => {
		const request = new Request('https://cache.test/nar/example.nar?bust=1');
		const hash = 'a'.repeat(64);
		const zstKeys = ['.nar.zst', '.nar.zstd', '.random.nar.zst'].map(
			(suffix) => narStoreUrl(request, { id: 1, is_public: 1 }, hash + suffix).href
		);
		expect(new Set(zstKeys).size).toBe(1);
		expect(zstKeys[0]).not.toContain('?');
		expect(new URL(zstKeys[0]).pathname).toBe(`/_nar_v2/${hash}.nar.zst`);

		const gzUrl = narStoreUrl(request, { id: 1, is_public: 1 }, hash + '.nar.gz');
		expect(gzUrl.pathname).toBe(`/_nar_v2/${hash}.nar.gz`);
		expect(gzUrl.href).not.toBe(zstKeys[0]);

		const bareUrl = narStoreUrl(request, { id: 1, is_public: 1 }, hash + '.nar');
		expect(bareUrl.pathname).toBe(`/_nar_v2/${hash}.nar`);

		const privateUrl = (id: number) =>
			narStoreUrl(request, { id, is_public: 0 }, hash + '.nar').href;
		expect(privateUrl(1)).not.toBe(privateUrl(2));
		expect(privateUrl(1)).not.toBe(bareUrl.href);
	});

	it('serves the representation matching the requested codec extension when multiple codecs coexist', async () => {
		const { db, sqlite } = fixture;
		const hash = 'd'.repeat(64);
		sqlite.exec(`
			INSERT INTO cache (id, name, keypair, is_public, compression, created_at) VALUES
				(1, 'gz-pub', '', 1, 'gzip', datetime('now')),
				(2, 'zst-pub', '', 1, 'zstd', datetime('now')),
				(3, 'raw-pub', '', 1, 'none', datetime('now'));
			INSERT INTO nar (id, state, nar_hash, nar_size, compression, num_chunks, created_at) VALUES
				(1, 'V', 'sha256:${hash}', 100, 'gz', 1, datetime('now')),
				(2, 'V', 'sha256:${hash}', 100, 'zstd', 1, datetime('now')),
				(3, 'V', 'sha256:${hash}', 100, 'none', 1, datetime('now'));
			INSERT INTO chunk (id, state, chunk_hash, chunk_size, compression, remote_file, remote_file_id, file_hash, file_size, created_at) VALUES
				(1, 'V', 'sha256:${hash}', 100, 'gz', '{"bucket":"cache","key":"nar/gz-key"}', 'nar/gz-key', 'f1', 4, datetime('now')),
				(2, 'V', 'sha256:${hash}', 100, 'zstd', '{"bucket":"cache","key":"nar/zst-key"}', 'nar/zst-key', 'f2', 4, datetime('now')),
				(3, 'V', 'sha256:${hash}', 100, 'none', '{"bucket":"cache","key":"nar/raw-key"}', 'nar/raw-key', 'f3', 4, datetime('now'));
			INSERT INTO chunkref (nar_id, seq, chunk_id, chunk_hash, compression) VALUES
				(1, 0, 1, 'sha256:${hash}', 'gz'),
				(2, 0, 2, 'sha256:${hash}', 'zstd'),
				(3, 0, 3, 'sha256:${hash}', 'none');
			INSERT INTO object (cache_id, store_path_hash, store_path, nar_id, created_at) VALUES
				(1, '${'a'.repeat(32)}', '/nix/store/${'a'.repeat(32)}-x', 1, datetime('now')),
				(2, '${'a'.repeat(32)}', '/nix/store/${'a'.repeat(32)}-x', 2, datetime('now')),
				(3, '${'a'.repeat(32)}', '/nix/store/${'a'.repeat(32)}-x', 3, datetime('now'));
		`);
		const r2 = new Map<string, Uint8Array>([
			['nar/gz-key', new Uint8Array([0x1f, 0x8b, 0x08, 0x00])],
			['nar/zst-key', new Uint8Array([0x28, 0xb5, 0x2f, 0xfd])],
			['nar/raw-key', new Uint8Array([0x0d, 0x00, 0x00, 0x00])]
		]);
		const env = {
			ATTIC_DB: db,
			CACHE_BUCKET: {
				get: async (key: string) => {
					const bytes = r2.get(key);
					if (!bytes) return null;
					return { size: bytes.length, body: new Response(bytes as BufferSource).body };
				}
			}
		} as unknown as App.Platform['env'];

		const zstRes = await serveStore(new Request(`https://cache.test/_nar_v2/${hash}.nar.zst`), env);
		expect(zstRes.status).toBe(200);
		expect(new Uint8Array(await zstRes.arrayBuffer())).toEqual(r2.get('nar/zst-key'));

		const gzRes = await serveStore(new Request(`https://cache.test/_nar_v2/${hash}.nar.gz`), env);
		expect(gzRes.status).toBe(200);
		expect(new Uint8Array(await gzRes.arrayBuffer())).toEqual(r2.get('nar/gz-key'));

		const rawRes = await serveStore(new Request(`https://cache.test/_nar_v2/${hash}.nar`), env);
		expect(rawRes.status).toBe(200);
		expect(new Uint8Array(await rawRes.arrayBuffer())).toEqual(r2.get('nar/raw-key'));
	});
	it('shares overlapping narinfo object lookups but reloads after the fill', async () => {
		const { db } = fixture;
		const prepare = vi.spyOn(db, 'prepare');
		try {
			const env = { ATTIC_DB: db } as App.Platform['env'];
			const read = () =>
				serveStore(new Request(`https://cache.test/unknown/${'b'.repeat(32)}.narinfo`), env);
			const queries = () =>
				prepare.mock.calls.filter(([sql]) => sql.includes('SELECT o.id, o.store_path_hash'));
			await Promise.all([read(), read(), read()]);
			expect(queries()).toHaveLength(1);
			await read();
			expect(queries()).toHaveLength(2);
		} finally {
			prepare.mockRestore();
		}
	});

	it('charges cold reads to the client the gateway stamped, before touching D1', async () => {
		const prepare = vi.fn();
		const keys: string[] = [];
		const env = {
			ATTIC_DB: { prepare },
			BACKEND_READ_LIMITER: {
				limit: async ({ key }: { key: string }) => {
					keys.push(key);
					return { success: false };
				}
			}
		} as unknown as App.Platform['env'];
		await expect(
			serveStore(
				new Request('https://cache.test/test/a.narinfo', {
					headers: { [CLIENT_IP_HEADER]: '203.0.113.7' }
				}),
				env
			)
		).rejects.toBeInstanceOf(AdmissionError);
		expect(keys).toEqual(['backend-read:203.0.113.7']);
		expect(prepare).not.toHaveBeenCalled();
	});
	it('streams oversized NARs through independently cached chunks', async () => {
		const { db, sqlite } = fixture;
		sqlite.exec(
			"INSERT INTO cache (id, name, keypair, is_public, created_at) VALUES (1, 'test', '', 1, datetime('now'))"
		);
		const hash = 'a'.repeat(64);
		const nar = await createNar(db, {
			state: 'V',
			nar_hash: `sha256:${hash}`,
			nar_size: 700 * 1024 * 1024,
			compression: 'zstd',
			num_chunks: 2
		});
		await createObject(db, {
			cache_id: 1,
			nar_id: nar,
			store_path_hash: 'a'.repeat(32),
			store_path: '/nix/store/test',
			references: [],
			system: null,
			deriver: null,
			sigs: [],
			ca: null,
			source: 'push',
			created_by: null
		});
		for (let i = 0; i < 2; i++) {
			const staged = await stageChunk(db, {
				state: 'P',
				chunk_hash: String(i),
				chunk_size: 400 * 1024 * 1024,
				file_hash: String(i),
				file_size: 300 * 1024 * 1024,
				compression: 'zstd',
				remote_file: JSON.stringify({ key: `chunk/${i}` }),
				remote_file_id: `chunk/${i}`
			});
			await publishChunk(db, staged!.id);
			await releaseChunkLocksById(db, [staged!.id]);
			await dbRun(insertChunkRefStmt(db, nar, i, null, String(i), 'zstd'));
		}
		const get = vi.fn();
		const fetch = vi.fn(async (request: Request): Promise<Response> =>
			new URL(request.url).pathname.startsWith('/_manifest/')
				? serveStore(request, { ATTIC_DB: db } as App.Platform['env'])
				: new Response('chunk')
		);
		const tasks: Promise<unknown>[] = [];
		const ctx = {
			exports: { CachedStore: { fetch, purgeTags: async () => {} } },
			waitUntil: (p: Promise<unknown>) => tasks.push(p)
		} as unknown as import('./platform').ExecutionContext;
		const env = { ATTIC_DB: db, CACHE_BUCKET: { get } } as unknown as App.Platform['env'];
		const response = await serveStore(
			new Request(`https://cache.test/_nar_v2/${hash}.nar`),
			env,
			ctx
		);
		expect(await response.text()).toBe('chunkchunk');
		expect(newFixedLengthStream).toHaveBeenCalledWith(600 * 1024 * 1024);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		await Promise.all(tasks);
		expect(
			fetch.mock.calls
				.filter(([r]) => !(r as Request).url.includes('/_manifest/'))
				.map(([r]) => (r as Request).url)
		).toEqual([
			'https://cache.internal/_chunk/chunk%2F0',
			'https://cache.internal/_chunk/chunk%2F1'
		]);
		expect(get).not.toHaveBeenCalled();
	});
	async function streamResponse(
		sizes: (number | null)[],
		bodies: (ReadableStream | null)[],
		cacheStatus = 200,
		stalled?: (request: Request) => Promise<Response>
	) {
		const hash = 'b'.repeat(64);
		const chunks = sizes.map((file_size, seq) => ({
			file_size,
			remote_file: JSON.stringify({ key: `chunk/${seq}` }),
			remote_file_id: `chunk/${seq}`
		}));
		const tasks: Promise<unknown>[] = [];
		const ctx = {
			exports: {
				CachedStore: {
					fetch: async (request: Request) => {
						const path = new URL(request.url).pathname;
						if (path.startsWith('/_chunk/')) {
							if (stalled && path.endsWith('%2F0')) return stalled(request);
							if (cacheStatus !== 200)
								return new Response('cache unavailable', { status: cacheStatus });
							const key = decodeURIComponent(path.slice('/_chunk/'.length));
							return new Response(bodies[Number(key.split('/')[1])]);
						}
						return Response.json({
							nar: { nar_hash: `sha256:${hash}`, num_chunks: chunks.length },
							chunks
						});
					}
				}
			},
			waitUntil: (p: Promise<unknown>) => tasks.push(p)
		} as unknown as import('./platform').ExecutionContext;
		const env = {
			CACHE_BUCKET: {
				get: async (key: string) => {
					const body = bodies[Number(key.split('/')[1])];
					return body ? { body } : null;
				}
			}
		} as unknown as App.Platform['env'];
		return {
			response: await serveStore(new Request(`https://cache.test/_nar_v2/${hash}.nar`), env, ctx),
			tasks
		};
	}

	it.each(['headers', 'first byte'])(
		'recovers a stalled chunk %s via R2 before the outer watchdog',
		async (phase) => {
			vi.useFakeTimers();
			try {
				let signal: AbortSignal | undefined;
				const cancel = vi.fn();
				const { response, tasks } = await streamResponse(
					[null, 3],
					[new Response('one').body!, new Response('two').body!],
					200,
					async (req) => {
						signal = req.signal;
						if (phase === 'headers') return new Promise<Response>(() => {});
						return new Response(new ReadableStream({ cancel }));
					}
				);
				const text = response.text();
				await vi.advanceTimersByTimeAsync(5001);
				expect(await text).toBe('onetwo');
				expect(signal?.aborted).toBe(true);
				if (phase === 'first byte') expect(cancel).toHaveBeenCalledOnce();
				await Promise.all(tasks);
			} finally {
				vi.useRealTimers();
			}
		}
	);

	it('does not bypass an explicit chunk cache refusal', async () => {
		const { response, tasks } = await streamResponse(
			[null, 3],
			[new Response('one').body!, new Response('two').body!],
			503
		);
		await expect(response.text()).rejects.toThrow('Chunk cache returned 503');
		await Promise.all(tasks);
	});

	it('writes the first cached fragment once and pipes the remainder in order', async () => {
		const source = new ReadableStream<Uint8Array>({
			start(c) {
				for (const n of [1, 2, 3]) c.enqueue(Uint8Array.of(n));
				c.close();
			}
		});
		const { response, tasks } = await streamResponse(
			[null, 1],
			[null, new Response(Uint8Array.of(4)).body!],
			200,
			async () => new Response(source)
		);
		expect(await response.bytes()).toEqual(Uint8Array.of(1, 2, 3, 4));
		await Promise.all(tasks);
	});

	it('never replays a cached chunk after its first bytes escape', async () => {
		let sent = false;
		const broken = new ReadableStream<Uint8Array>(
			{
				pull(c) {
					if (sent) c.error(new Error('partial cached chunk'));
					else {
						sent = true;
						c.enqueue(new Uint8Array([42]));
					}
				}
			},
			{ highWaterMark: 0 }
		);
		const { response, tasks } = await streamResponse(
			[null, 3],
			[new Response('one').body!, new Response('two').body!],
			200,
			async () => new Response(broken)
		);
		await expect(response.text()).rejects.toThrow('partial cached chunk');
		await Promise.all(tasks);
	});

	it('enforces the compressed total for cacheable multi-chunk responses', async () => {
		const { response, tasks } = await streamResponse(
			[3, 3],
			[new Response('one').body!, new Response('two').body!]
		);
		expect(response.headers.get('Content-Length')).toBe('6');
		expect(response.headers.get('Cache-Control')).toContain('immutable');
		expect(await response.text()).toBe('onetwo');
		await Promise.all(tasks);
		expect(newFixedLengthStream).toHaveBeenCalledWith(6);
	});

	it('does not cache assembled bodies without a known compressed length', async () => {
		const { response, tasks } = await streamResponse(
			[null, 3],
			[new Response('one').body!, new Response('two').body!]
		);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(response.headers.has('Content-Length')).toBe(false);
		expect(await response.text()).toBe('onetwo');
		await Promise.all(tasks);
		expect(newFixedLengthStream).not.toHaveBeenCalled();
	});

	it('errors the response body when an R2 chunk disconnects mid-transfer', async () => {
		let reads = 0;
		const broken = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (reads++ === 0) controller.enqueue(new TextEncoder().encode('part'));
				else controller.error(new Error('Network connection lost'));
			}
		});
		const { response, tasks } = await streamResponse([3, 8], [new Response('one').body!, broken]);
		await expect(response.arrayBuffer()).rejects.toThrow('Network connection lost');
		await Promise.all(tasks);
	});

	it('errors the response body when a later stored chunk is missing', async () => {
		const { response, tasks } = await streamResponse([3, 3], [new Response('one').body!, null]);
		await expect(response.arrayBuffer()).rejects.toThrow('File not found in storage');
		await Promise.all(tasks);
	});

	it.each([502, 520])(
		'reports the failing chunk and actual R2 source after a chunk-cache %i fallback',
		async (status) => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				const broken = new ReadableStream<Uint8Array>({
					pull(c) {
						c.error(new Error('R2 body disconnected'));
					}
				});
				const { response, tasks } = await streamResponse(
					[null, 8],
					[new Response('one').body!, broken],
					status
				);
				await expect(response.arrayBuffer()).rejects.toThrow('R2 body disconnected');
				await Promise.all(tasks);
				expect(error.mock.calls.map(([entry]) => JSON.parse(entry))).toContainEqual(
					expect.objectContaining({
						event: 'nimbus.stream',
						status: 'error',
						narHash: 'b'.repeat(64),
						chunk: { index: 1, key: 'chunk/1', source: 'r2' },
						phase: 'pipe',
						error: 'R2 body disconnected',
						completedChunks: 1
					})
				);
			} finally {
				error.mockRestore();
			}
		}
	);
});
