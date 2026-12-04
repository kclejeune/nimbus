import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { invalidateCacheRow } from './cache-lookup';
import { withWasmSlot } from './compression';
import { memoryBucket, stubDigestStream, testDatabase } from './test-db';
import {
	admitUpload,
	handleCdcChunkPut,
	handleCdcComplete,
	handleUploadPath,
	UPLOAD_SLOT_BYTES,
	uploadMemory,
	uploadWeight,
	type CdcManifest
} from './upload';

vi.mock('./compression', async () => (await import('./test-db')).fakeCompression());

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => (resolve = done));
	return { promise, resolve };
}
const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const chunkRequest = (body: BodyInit) =>
	new Request('https://cache.test/chunk', { method: 'PUT', body, duplex: 'half' } as RequestInit);
const fixtureChunkWeight = 1024 * 1024 + 6;
let fixture: ReturnType<typeof testDatabase>;
let storage: ReturnType<typeof memoryBucket>;
let env: App.Platform['env'];
beforeEach(() => {
	invalidateCacheRow();
	fixture = testDatabase();
	fixture.sqlite.exec(
		"INSERT INTO cache (name,keypair,compression,created_at) VALUES ('test','','zstd',datetime('now'))"
	);
	storage = memoryBucket();
	env = {
		ATTIC_DB: fixture.db,
		CACHE_BUCKET: storage.bucket,
		SESSION_SECRET: 'upload-concurrency-test-secret'
	} as unknown as App.Platform['env'];
	stubDigestStream();
});
afterEach(() => {
	fixture.sqlite.close();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function seed() {
	const raws = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])];
	const chunks = [];
	for (const raw of raws) {
		const hash = hashOf(raw);
		const response = await handleCdcChunkPut(chunkRequest(raw), env, hash, 'test');
		const { proof } = (await response.json()) as { proof: string };
		chunks.push({ hash, size: raw.length, proof });
	}
	const all = new Uint8Array([...raws[0], ...raws[1]]);
	const manifest: CdcManifest = {
		nar_info: {
			cache: 'test',
			store_path_hash: 'a'.repeat(32),
			store_path: `/nix/store/${'a'.repeat(32)}-test`,
			references: [],
			sigs: [],
			system: null,
			deriver: null,
			ca: null,
			nar_hash: `sha256:${hashOf(all)}`
		},
		nar_size: all.length,
		chunks
	};
	return { manifest, raws };
}

it('leaves a WASM slot available while a chunk PUT waits for its request body', async () => {
	const reading = deferred<void>();
	const resume = deferred<void>();
	const raw = new Uint8Array([1, 2, 3]);
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				reading.resolve();
				await resume.promise;
				controller.enqueue(raw);
				controller.close();
			}
		},
		{ highWaterMark: 0 }
	);
	const request = chunkRequest(body);
	const release = await admitUpload(request, 'chunk');
	const uploading = handleCdcChunkPut(request, env, hashOf(raw), 'test', undefined, release);
	try {
		await reading.promise;
		expect(await withWasmSlot(async () => 'available')).toBe('available');
	} finally {
		resume.resolve();
		try {
			expect((await uploading).status).toBe(200);
		} finally {
			release();
		}
	}
});

it('returns raw-buffer memory while a verified chunk waits for R2 persistence', async () => {
	const persisting = deferred<void>();
	const resume = deferred<void>();
	const put = storage.bucket.put.getMockImplementation()!;
	vi.spyOn(storage.bucket, 'put').mockImplementation(async (...args) => {
		persisting.resolve();
		await resume.promise;
		return put(...args);
	});
	const raw = new Uint8Array([1, 2, 3]);
	const request = chunkRequest(raw);
	const blocker = await admitUpload(request, 'chunk');
	const release = await admitUpload(request, 'chunk');
	const uploading = handleCdcChunkPut(request, env, hashOf(raw), 'test', undefined, release);
	let acquired = false;
	try {
		await persisting.promise;
		acquired = uploadMemory.tryAcquire(UPLOAD_SLOT_BYTES / 2);
		expect(acquired).toBe(true);
	} finally {
		if (acquired) uploadMemory.release(UPLOAD_SLOT_BYTES / 2);
		resume.resolve();
		try {
			expect((await uploading).status).toBe(200);
		} finally {
			release();
			blocker();
		}
	}
});

it('shrinks a deduplicated path reservation while its possession proof is streaming', async () => {
	const { manifest, raws } = await seed();
	expect((await handleCdcComplete(env, undefined, manifest)).status).toBe(200);
	const reading = deferred<void>();
	const resume = deferred<void>();
	const request = new Request('https://cache.test/_api/v1/upload-path', {
		method: 'PUT',
		headers: {
			'X-Attic-Nar-Info': JSON.stringify({
				...manifest.nar_info,
				store_path_hash: 'b'.repeat(32),
				store_path: `/nix/store/${'b'.repeat(32)}-other`
			})
		},
		body: new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					reading.resolve();
					await resume.promise;
					controller.enqueue(raws[0]);
					controller.enqueue(raws[1]);
					controller.close();
				}
			},
			{ highWaterMark: 0 }
		),
		duplex: 'half'
	} as RequestInit);
	const release = await admitUpload(request, 'path');
	expect(uploadMemory.snapshot().usedBytes).toBe(UPLOAD_SLOT_BYTES);
	const upload = handleUploadPath(request, env, undefined, () => true, null, release);
	try {
		await reading.promise;
		expect(uploadMemory.snapshot()).toMatchObject({ usedBytes: 1024 * 1024, active: 1 });
	} finally {
		resume.resolve();
		try {
			const response = await upload;
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ kind: 'deduplicated' });
		} finally {
			release();
		}
	}
});

it('prefetches the next R2 chunk without holding WASM or exceeding the shared byte budget', async () => {
	const { manifest, raws } = await seed();
	const reading = deferred<void>();
	const resume = deferred<void>();
	const get = storage.bucket.get.getMockImplementation()!;
	let calls = 0;
	vi.spyOn(storage.bucket, 'get').mockImplementation(async (key) => {
		const object = await get(key);
		if (++calls !== 1) return object;
		return {
			...object!,
			body: new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						reading.resolve();
						await resume.promise;
						controller.enqueue(raws[0]);
						controller.close();
					}
				},
				{ highWaterMark: 0 }
			)
		};
	});
	const completing = handleCdcComplete(env, undefined, manifest);
	let acquired = false;
	try {
		await reading.promise;
		expect(storage.bucket.get).toHaveBeenCalledTimes(2);
		expect(await withWasmSlot(async () => 'available')).toBe('available');
		acquired = uploadMemory.tryAcquire(UPLOAD_SLOT_BYTES);
		expect(acquired).toBe(true);
		expect(uploadMemory.snapshot().usedBytes).toBeLessThan(2 * UPLOAD_SLOT_BYTES);
	} finally {
		if (acquired) uploadMemory.release(UPLOAD_SLOT_BYTES);
		resume.resolve();
		expect((await completing).status).toBe(200);
	}
	expect(
		fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM chunk WHERE holders_count != 0').get()!.n
	).toBe(0);
});

it('cancels unused read-ahead and releases memory and holds after corrupt stored bytes', async () => {
	const { manifest } = await seed();
	const keys = [...storage.objects.keys()];
	storage.objects.set(keys[0], new Uint8Array([9, 9, 9]));
	const cancelled = vi.fn();
	const get = storage.bucket.get.getMockImplementation()!;
	vi.spyOn(storage.bucket, 'get').mockImplementation(async (key) =>
		key === keys[1]
			? {
					body: new ReadableStream<Uint8Array>({ cancel: cancelled }),
					size: 3,
					json: async () => null
				}
			: get(key)
	);
	const response = await handleCdcComplete(env, undefined, manifest);
	expect(response.status).toBe(409);
	expect(cancelled).toHaveBeenCalledOnce();
	expect(
		fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM chunk WHERE holders_count != 0').get()!.n
	).toBe(0);
	expect(fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM nar').get()!.n).toBe(0);
	const acquired = uploadMemory.tryAcquire(2 * UPLOAD_SLOT_BYTES);
	if (acquired) uploadMemory.release(2 * UPLOAD_SLOT_BYTES);
	expect(acquired).toBe(true);
});

it('rejects a completion body that exceeds the R2 size used for admission', async () => {
	const { manifest } = await seed();
	const firstKey = [...storage.objects.keys()][0];
	const get = storage.bucket.get.getMockImplementation()!;
	vi.spyOn(storage.bucket, 'get').mockImplementation(async (key) => {
		const object = await get(key);
		return key === firstKey ? { ...object!, size: 2 } : object;
	});
	const response = await handleCdcComplete(env, undefined, manifest);
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({ missing_chunk_hashes: [manifest.chunks[0].hash] });
	expect(uploadMemory.snapshot()).toMatchObject({ usedBytes: 0, active: 0 });
});

it.each(['recovers', 'fails again'] as const)(
	'retries only the incomplete chunk when the second R2 read %s',
	async (outcome) => {
		const { manifest, raws } = await seed();
		const [firstKey, secondKey] = [...storage.objects.keys()];
		const get = storage.bucket.get.getMockImplementation()!;
		let attempts = 0;
		vi.spyOn(storage.bucket, 'get').mockImplementation(async (key) => {
			const object = await get(key);
			if (key === secondKey && (++attempts === 1 || outcome === 'fails again')) {
				return { ...object!, body: new Response(raws[1].subarray(0, 1)).body };
			}
			return object;
		});
		const completion = handleCdcComplete(env, undefined, manifest);
		if (outcome === 'recovers') {
			expect((await completion).status).toBe(200);
		} else {
			await expect(completion).rejects.toMatchObject({
				message: 'Chunk storage temporarily unavailable',
				retryAfter: 5
			});
			expect(fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM nar').get()!.n).toBe(0);
		}
		expect(attempts).toBe(2);
		expect(storage.bucket.get.mock.calls.filter(([key]) => key === firstKey)).toHaveLength(1);
		expect(
			fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM chunk WHERE file_hash IS NULL').get()!.n
		).toBe(0);
		expect(
			fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM chunk WHERE holders_count != 0').get()!.n
		).toBe(0);
		expect(uploadMemory.snapshot()).toMatchObject({ usedBytes: 0, active: 0 });
	}
);

it('releases admission on cancellation while an R2 retry waits for headers', async () => {
	const { manifest, raws } = await seed();
	const firstKey = [...storage.objects.keys()][0];
	const get = storage.bucket.get.getMockImplementation()!;
	const retrying = deferred<void>();
	const resume = deferred<void>();
	const cancelled = deferred<void>();
	const abort = new AbortController();
	let attempts = 0;
	vi.spyOn(storage.bucket, 'get').mockImplementation(async (key) => {
		const object = await get(key);
		if (key !== firstKey) return object;
		if (++attempts === 1) {
			return { ...object!, body: new Response(raws[0].subarray(0, 1)).body };
		}
		retrying.resolve();
		await resume.promise;
		const body = new ReadableStream<Uint8Array>({ cancel: () => cancelled.resolve() });
		return { ...object!, body };
	});
	const completion = handleCdcComplete(env, undefined, manifest, abort.signal);
	const failed = expect(completion).rejects.toThrow('Chunk storage temporarily unavailable');
	try {
		await retrying.promise;
		abort.abort();
		await failed;
		expect(uploadMemory.snapshot()).toMatchObject({ usedBytes: 0, active: 0 });
	} finally {
		resume.resolve();
	}
	await cancelled.promise;
});

it('does not buffer completion bodies while admission is full, and releases holds on refusal', async () => {
	const { manifest } = await seed();
	const read = vi.fn();
	const cancelled = vi.fn();
	vi.spyOn(storage.bucket, 'get').mockImplementation(async () => ({
		body: new ReadableStream<Uint8Array>({ pull: read, cancel: cancelled }, { highWaterMark: 0 }),
		size: 3,
		json: async () => null
	}));
	const held = 2 * UPLOAD_SLOT_BYTES;
	const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
	expect(uploadMemory.tryAcquire(held)).toBe(true);
	vi.useFakeTimers();
	try {
		const completion = handleCdcComplete(env, undefined, manifest).catch((error: Error) => error);
		await vi.waitFor(() => expect(storage.bucket.get).toHaveBeenCalledTimes(2));
		expect(read).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(5100);
		expect(await completion).toMatchObject({ message: 'Upload memory busy; retry shortly' });
		expect(warning.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
			expect.objectContaining({
				event: 'nimbus.upload_admission',
				kind: 'completion',
				outcome: 'refused',
				requestedBytes: fixtureChunkWeight,
				waitLimitMs: 5_000,
				after: expect.objectContaining({
					usedBytes: held,
					active: 1,
					prefetchBytes: 0,
					prefetchActive: 0
				})
			})
		);
		expect(read).not.toHaveBeenCalled();
		expect(cancelled).toHaveBeenCalledTimes(2);
		expect(
			fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM chunk WHERE holders_count != 0').get()!.n
		).toBe(0);
		expect(fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM nar').get()!.n).toBe(0);
	} finally {
		uploadMemory.release(held);
		vi.useRealTimers();
	}
	const acquired = uploadMemory.tryAcquire(held);
	if (acquired) uploadMemory.release(held);
	expect(acquired).toBe(true);
});

it('admits a path upload while slow completion reads hold foreground and read-ahead buffers', async () => {
	const { manifest, raws } = await seed();
	const firstReading = deferred<void>();
	const secondReading = deferred<void>();
	const resume = deferred<void>();
	let index = 0;
	vi.spyOn(storage.bucket, 'get').mockImplementation(async () => {
		const i = index++;
		if (i === 1) await firstReading.promise;
		return {
			size: raws[i].length,
			body: new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						(i === 0 ? firstReading : secondReading).resolve();
						await resume.promise;
						controller.enqueue(raws[i]);
						controller.close();
					}
				},
				{ highWaterMark: 0 }
			),
			json: async () => null
		};
	});
	const completion = handleCdcComplete(env, undefined, manifest);
	try {
		await secondReading.promise;
		expect(uploadMemory.snapshot()).toMatchObject({
			usedBytes: 2 * fixtureChunkWeight,
			active: 2
		});
		expect(await withWasmSlot(async () => 'available')).toBe('available');
		const bytes = 3 * 1024 * 1024;
		const release = await admitUpload(
			new Request('https://cache.test/_api/v1/upload-path', {
				method: 'PUT',
				headers: { 'Content-Length': String(bytes) }
			}),
			'path'
		);
		try {
			expect(uploadMemory.snapshot()).toMatchObject({
				usedBytes: 2 * fixtureChunkWeight + uploadWeight(bytes),
				active: 3,
				queued: 0
			});
		} finally {
			release();
		}
	} finally {
		resume.resolve();
	}
	expect((await completion).status).toBe(200);
	expect(uploadMemory.tryAcquire(2 * UPLOAD_SLOT_BYTES)).toBe(true);
	uploadMemory.release(2 * UPLOAD_SLOT_BYTES);
});

it('cancels a buffered next body immediately when verification of the current chunk fails', async () => {
	const { manifest } = await seed();
	const firstReading = deferred<void>();
	const secondReading = deferred<void>();
	const resume = deferred<void>();
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	let index = 0;
	vi.spyOn(storage.bucket, 'get').mockImplementation(async () => {
		const i = index++;
		if (i === 1) await firstReading.promise;
		return {
			size: 3,
			body: new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						if (i === 1) {
							secondReading.resolve();
							return new Promise<void>(() => {});
						}
						firstReading.resolve();
						await resume.promise;
						controller.enqueue(new Uint8Array([9, 9, 9]));
						controller.close();
					},
					cancel
				},
				{ highWaterMark: 0 }
			),
			json: async () => null
		};
	});
	const completion = handleCdcComplete(env, undefined, manifest);
	await secondReading.promise;
	resume.resolve();
	expect((await completion).status).toBe(409);
	expect(cancel).toHaveBeenCalledOnce();
	expect(fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM nar').get()!.n).toBe(0);
	expect(
		fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM chunk WHERE holders_count != 0').get()!.n
	).toBe(0);
	expect(uploadMemory.tryAcquire(2 * UPLOAD_SLOT_BYTES)).toBe(true);
	uploadMemory.release(2 * UPLOAD_SLOT_BYTES);
});

it('lets two completions progress when their leading chunks fill the remaining budget', async () => {
	const { manifest } = await seed();
	const firstKey = [...storage.objects.keys()][0];
	const bothReading = deferred<void>();
	const resume = deferred<void>();
	let leaders = 0;
	vi.spyOn(storage.bucket, 'get').mockImplementation(async (key) => {
		if (key !== firstKey) await bothReading.promise;
		return {
			size: 3,
			body: new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						if (key === firstKey) {
							if (++leaders === 2) bothReading.resolve();
							await resume.promise;
						}
						controller.enqueue(storage.objects.get(key)!);
						controller.close();
					}
				},
				{ highWaterMark: 0 }
			),
			json: async () => null
		};
	});
	const other = {
		...manifest,
		nar_info: {
			...manifest.nar_info,
			store_path_hash: 'b'.repeat(32),
			store_path: `/nix/store/${'b'.repeat(32)}-test`
		}
	};
	const blocker = 2 * UPLOAD_SLOT_BYTES - 2 * fixtureChunkWeight;
	expect(uploadMemory.tryAcquire(blocker)).toBe(true);
	const completions = [
		handleCdcComplete(env, undefined, manifest),
		handleCdcComplete(env, undefined, other)
	];
	try {
		await bothReading.promise;
		expect(uploadMemory.tryAcquire(1)).toBe(false);
	} finally {
		resume.resolve();
		try {
			expect((await Promise.all(completions)).map((r) => r.status)).toEqual([200, 200]);
		} finally {
			uploadMemory.release(blocker);
		}
	}
	expect(uploadMemory.tryAcquire(2 * UPLOAD_SLOT_BYTES)).toBe(true);
	uploadMemory.release(2 * UPLOAD_SLOT_BYTES);
});
