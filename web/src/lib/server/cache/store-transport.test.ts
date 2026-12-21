import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdmissionError } from './admission';
import { noteD1Overload } from './d1-pressure';
import type { ExecutionContext } from './platform';
import {
	readViaStore,
	readBestEffortViaStore,
	readStoreMetadata,
	withStoreRecovery,
	STORE_BODY_IDLE_TIMEOUT_MS,
	STORE_HEADER_TIMEOUT_MS,
	STORE_METADATA_HEADER_TIMEOUT_MS,
	STORE_NARINFO_HEADER_TIMEOUT_MS,
	STORE_BEST_EFFORT_TIMEOUT_MS
} from './store-transport';

const request = () => new Request('https://cache.test/_nar_v2/abc.nar');
const context = (fetch: (request: Request) => Promise<Response>) =>
	({ exports: { CachedStore: { fetch } } }) as unknown as ExecutionContext;

beforeEach(() => {
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

it('uses one body watchdog across a burst of fragments', async () => {
	const timeout = vi.spyOn(globalThis, 'setTimeout');
	let remaining = 1000;
	const source = new ReadableStream<Uint8Array>({
		pull(c) {
			if (remaining-- > 0) c.enqueue(new Uint8Array([42]));
			else c.close();
		}
	});
	const response = await readViaStore(
		context(async () => new Response(source)),
		request(),
		vi.fn()
	);
	expect(await response.bytes()).toEqual(new Uint8Array(1000).fill(42));
	// One header deadline and one body watchdog, independent of fragment count.
	expect(timeout).toHaveBeenCalledTimes(2);
});

it.each([2, 4])(
	'rejects a cached body whose declared length %i contradicts its bytes',
	async (length) => {
		const response = await readViaStore(
			context(
				async () =>
					new Response('abc', {
						headers: { 'Content-Length': String(length) }
					})
			),
			request(),
			vi.fn()
		);
		await expect(response.bytes()).rejects.toThrow('Content-Length');
		expect(console.error).toHaveBeenCalledOnce();
	}
);

it('does not time out between downstream pulls even with an armed watchdog', async () => {
	vi.useFakeTimers();
	let calls = 0;
	const source = new ReadableStream<Uint8Array>(
		{
			pull(c) {
				if (calls++ < 2) c.enqueue(new Uint8Array([1, 2]));
				else c.close();
			}
		},
		{ highWaterMark: 0 }
	);
	const response = await readViaStore(
		context(async () => new Response(source)),
		request(),
		vi.fn()
	);
	const reader = response.body!.getReader();
	expect((await reader.read()).value).toEqual(new Uint8Array([1, 2]));
	await vi.advanceTimersByTimeAsync(STORE_BODY_IDLE_TIMEOUT_MS * 2);
	expect((await reader.read()).value).toEqual(new Uint8Array([1, 2]));
	expect((await reader.read()).done).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
	expect(console.error).not.toHaveBeenCalled();
});

it('cancels a pending body read when the caller disconnects after headers', async () => {
	vi.useFakeTimers();
	const abort = new AbortController();
	const cancel = vi.fn();
	const source = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
	const response = await readViaStore(
		context(async () => new Response(source)),
		new Request(request(), { signal: abort.signal }),
		vi.fn()
	);
	const failed = expect(response.bytes()).rejects.toThrow('caller disconnected');
	await vi.advanceTimersByTimeAsync(0);
	abort.abort(new Error('caller disconnected'));
	await failed;
	expect(cancel).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
	expect(console.error).not.toHaveBeenCalled();
});

it('aborts the store invocation and releases its lock even when body cancellation hangs', async () => {
	vi.useFakeTimers();
	let signal!: AbortSignal;
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	const source = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
	const response = await readViaStore(
		context(async (r) => {
			signal = r.signal;
			return new Response(source);
		}),
		request(),
		vi.fn()
	);
	const failed = expect(response.bytes()).rejects.toBeInstanceOf(AdmissionError);
	await vi.advanceTimersByTimeAsync(STORE_BODY_IDLE_TIMEOUT_MS);
	await failed;
	expect(signal.aborted).toBe(true);
	expect(source.locked).toBe(false);
	expect(cancel).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

it('keeps a watchdog accurate across multiple progress intervals', async () => {
	vi.useFakeTimers();
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const source = new ReadableStream<Uint8Array>(
		{
			start(c) {
				controller = c;
			}
		},
		{ highWaterMark: 0 }
	);
	const response = await readViaStore(
		context(async () => new Response(source)),
		request(),
		vi.fn()
	);
	const reader = response.body!.getReader();
	for (let i = 0; i < 3; i++) {
		const reading = reader.read();
		await vi.advanceTimersByTimeAsync(STORE_BODY_IDLE_TIMEOUT_MS - 1000);
		controller.enqueue(new Uint8Array([i]));
		expect((await reading).value).toEqual(new Uint8Array([i]));
	}
	const failed = expect(reader.read()).rejects.toBeInstanceOf(AdmissionError);
	await vi.advanceTimersByTimeAsync(STORE_BODY_IDLE_TIMEOUT_MS);
	await failed;
	expect(vi.getTimerCount()).toBe(0);
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it('abandons stalled cache headers and cleans up a late response without delaying fallback', async () => {
	vi.useFakeTimers();
	let resolve!: (response: Response) => void;
	const pending = new Promise<Response>((r) => (resolve = r));
	let signal!: AbortSignal;
	const ctx = context(async (r) => {
		signal = r.signal;
		return pending;
	});
	const direct = vi.fn(async () => new Response('uncached'));
	const reading = readViaStore(ctx, request(), direct);
	await vi.advanceTimersByTimeAsync(STORE_HEADER_TIMEOUT_MS - 1);
	expect(direct).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(await (await reading).text()).toBe('uncached');
	expect(signal.aborted).toBe(true);
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	resolve(new Response(new ReadableStream({ cancel })));
	await vi.advanceTimersByTimeAsync(0);
	expect(cancel).toHaveBeenCalledOnce();
	expect(direct).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

it.each(['/_meta/path/hash', '/_upstream_config/1', '/_manifest/cache/hash'])(
	'recovers pure metadata headers promptly for %s, with one independent attempt',
	async (path) => {
		vi.useFakeTimers();
		const direct = vi.fn(async () => new Response('recovered'));
		const fetch = vi.fn(() => new Promise<Response>(() => {}));
		const pending = readViaStore(context(fetch), new Request('https://cache.test' + path), direct);
		await vi.advanceTimersByTimeAsync(STORE_METADATA_HEADER_TIMEOUT_MS - 1);
		expect(direct).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(await (await pending).text()).toBe('recovered');
		expect(direct).toHaveBeenCalledOnce();
		expect(fetch).toHaveBeenCalledOnce();
	}
);

it('allows a five-second upstream probe in a combined narinfo envelope, then bounds stalled headers', async () => {
	vi.useFakeTimers();
	const direct = vi.fn(async () => new Response('recovered'));
	const req = new Request('https://cache.test/_anonymous_narinfo_v2/hash');
	const fetch = vi.fn(async () => {
		await new Promise((r) => setTimeout(r, 5_500));
		return new Response('upstream');
	});
	const pending = readViaStore(context(fetch), req, direct);
	await vi.advanceTimersByTimeAsync(5_500);
	expect(await (await pending).text()).toBe('upstream');
	expect(direct).not.toHaveBeenCalled();
	const stalled = readViaStore(
		context(() => new Promise<Response>(() => {})),
		req,
		direct
	);
	await vi.advanceTimersByTimeAsync(STORE_NARINFO_HEADER_TIMEOUT_MS);
	expect(await (await stalled).text()).toBe('recovered');
	expect(direct).toHaveBeenCalledOnce();
});

it.each(['before', 'during'] as const)(
	'retains the old deadline when D1 overload is observed %s a metadata wait',
	async (when) => {
		vi.useFakeTimers();
		// Past times keep this file's isolate-local pressure from leaking into real-clock tests.
		vi.setSystemTime(when === 'before' ? 100_000 : 200_000);
		const overload = new Error('D1 DB is overloaded. Requests queued for too long.');
		if (when === 'before') noteD1Overload(overload);
		let resolve!: (response: Response) => void;
		const direct = vi.fn(async () => new Response('direct'));
		const pending = readViaStore(
			context(
				() =>
					new Promise<Response>((r) => {
						resolve = r;
					})
			),
			new Request('https://cache.test/_meta/path/hash'),
			direct
		);
		await vi.advanceTimersByTimeAsync(STORE_METADATA_HEADER_TIMEOUT_MS - 100);
		if (when === 'during') noteD1Overload(overload);
		await vi.advanceTimersByTimeAsync(101);
		expect(direct).not.toHaveBeenCalled();
		resolve(new Response('original read'));
		expect(await (await pending).text()).toBe('original read');
		expect(direct).not.toHaveBeenCalled();
	}
);

it('keeps overload grace bounded to ten seconds and makes just one recovery attempt', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(300_000);
	const direct = vi.fn(async () => new Response('recovered'));
	const pending = readViaStore(
		context(() => new Promise<Response>(() => {})),
		new Request('https://cache.test/_meta/path/hash'),
		direct
	);
	await vi.advanceTimersByTimeAsync(STORE_METADATA_HEADER_TIMEOUT_MS - 100);
	noteD1Overload(new Error('D1 DB is overloaded'));
	await vi.advanceTimersByTimeAsync(
		STORE_HEADER_TIMEOUT_MS - STORE_METADATA_HEADER_TIMEOUT_MS + 100
	);
	expect(await (await pending).text()).toBe('recovered');
	expect(direct).toHaveBeenCalledOnce();
});

it.each([502, 520])(
	'recovers from a caching-layer %i without waiting for broken cleanup',
	async (status) => {
		const cancel = vi.fn(() => new Promise<void>(() => {}));
		const fetch = async () => new Response(new ReadableStream({ cancel }), { status });
		const direct = vi.fn(async () => new Response('recovered'));
		expect(await (await readViaStore(context(fetch), request(), direct)).text()).toBe('recovered');
		expect(direct).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
	}
);

it('abandons optional headers promptly without origin recovery or poisoning required reads', async () => {
	vi.useFakeTimers();
	let resolve!: (response: Response) => void;
	let signal!: AbortSignal;
	const fetch = vi
		.fn<(r: Request) => Promise<Response>>()
		.mockImplementationOnce(async (r: Request) => {
			signal = r.signal;
			return new Promise<Response>((r) => (resolve = r));
		})
		.mockResolvedValueOnce(new Response('cached'));
	const direct = vi.fn();
	await withStoreRecovery(async () => {
		const failed = expect(
			readBestEffortViaStore(context(fetch), request(), direct)
		).rejects.toBeInstanceOf(AdmissionError);
		await vi.advanceTimersByTimeAsync(STORE_BEST_EFFORT_TIMEOUT_MS);
		await failed;
		expect(signal.aborted).toBe(true);
		expect(await (await readViaStore(context(fetch), request(), direct)).text()).toBe('cached');
	});
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	resolve(new Response(new ReadableStream({ cancel })));
	await vi.advanceTimersByTimeAsync(0);
	expect(cancel).toHaveBeenCalledOnce();
	expect(direct).not.toHaveBeenCalled();
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(vi.getTimerCount()).toBe(0);
});

it.each([502, 520])(
	'does not recover an optional caching-layer %i against the origin',
	async (status) => {
		const cancel = vi.fn(() => new Promise<void>(() => {}));
		const direct = vi.fn();
		await expect(
			readBestEffortViaStore(
				context(async () => new Response(new ReadableStream({ cancel }), { status })),
				request(),
				direct
			)
		).rejects.toBeInstanceOf(AdmissionError);
		expect(direct).not.toHaveBeenCalled();
		expect(cancel).toHaveBeenCalledOnce();
	}
);

it('skips optional work after foreground recovery bypasses the store', async () => {
	const fetch = vi.fn(async () => new Response(null, { status: 502 }));
	const direct = vi.fn(async () => new Response('required'));
	await withStoreRecovery(async () => {
		await (await readViaStore(context(fetch), request(), direct)).text();
		await expect(readBestEffortViaStore(context(fetch), request(), direct)).rejects.toBeInstanceOf(
			AdmissionError
		);
	});
	expect(fetch).toHaveBeenCalledOnce();
	expect(direct).toHaveBeenCalledOnce();
});

it('preserves transport errors for the combined narinfo recovery policy', async () => {
	const direct = vi.fn();
	await expect(
		readViaStore(
			context(async () => {
				throw new Error('Network connection lost');
			}),
			request(),
			direct
		)
	).rejects.toThrow('Network connection lost');
	expect(direct).not.toHaveBeenCalled();
});

it('preserves an explicit backend refusal instead of retrying it', async () => {
	const direct = vi.fn();
	const response = await readViaStore(
		context(
			async () => new Response('budget refused', { status: 503, headers: { 'Retry-After': '60' } })
		),
		request(),
		direct
	);
	expect(response.status).toBe(503);
	expect(response.headers.get('Retry-After')).toBe('60');
	expect(await response.text()).toBe('budget refused');
	expect(direct).not.toHaveBeenCalled();
});

it('bounds an idle partial body, reports its byte offset, and never splices in another response', async () => {
	vi.useFakeTimers();
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	const source = new ReadableStream<Uint8Array>({
		start(c) {
			c.enqueue(new Uint8Array([1, 2, 3]));
		},
		cancel
	});
	const direct = vi.fn();
	const response = await readViaStore(
		context(
			async () =>
				new Response(source, { headers: { 'Content-Length': '6', 'CF-Cache-Status': 'HIT' } })
		),
		request(),
		direct
	);
	const reader = response.body!.getReader();
	expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]));
	const failed = expect(reader.read()).rejects.toBeInstanceOf(AdmissionError);
	await vi.advanceTimersByTimeAsync(STORE_BODY_IDLE_TIMEOUT_MS);
	await failed;
	expect(cancel).toHaveBeenCalledOnce();
	expect(direct).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
	expect(vi.mocked(console.error).mock.calls.map(([s]) => JSON.parse(s))).toContainEqual(
		expect.objectContaining({
			event: 'nimbus.store_transport',
			phase: 'body',
			bytes: 3,
			expectedBytes: '6',
			edge: 'HIT'
		})
	);
});

it('does not time out a slow downstream consumer, preserves range headers, and clears timers', async () => {
	vi.useFakeTimers();
	const pull = vi.fn((c: ReadableStreamDefaultController<Uint8Array>) => {
		c.enqueue(new Uint8Array([7, 8]));
		c.close();
	});
	const source = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
	const response = await readViaStore(
		context(
			async () =>
				new Response(source, {
					status: 206,
					headers: { 'Content-Range': 'bytes 0-1/4', 'Content-Length': '2' }
				})
		),
		request(),
		vi.fn()
	);
	await vi.advanceTimersByTimeAsync(STORE_BODY_IDLE_TIMEOUT_MS * 2);
	expect(pull).not.toHaveBeenCalled();
	expect(response.status).toBe(206);
	expect(response.headers.get('Content-Range')).toBe('bytes 0-1/4');
	expect(await response.bytes()).toEqual(new Uint8Array([7, 8]));
	expect(source.locked).toBe(false);
	expect(vi.getTimerCount()).toBe(0);
	expect(console.warn).not.toHaveBeenCalled();
});

it('cancels an unused body without starting a source read', async () => {
	const pull = vi.fn();
	const cancel = vi.fn();
	const source = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
	const response = await readViaStore(
		context(async () => new Response(source)),
		request(),
		vi.fn()
	);
	await response.body!.cancel();
	expect(pull).not.toHaveBeenCalled();
	expect(cancel).toHaveBeenCalledOnce();
});

it('does not retry a caller-aborted fetch', async () => {
	const abort = new AbortController();
	const req = new Request(request(), { signal: abort.signal });
	const direct = vi.fn();
	const reading = readViaStore(
		context(
			(r) =>
				new Promise((_resolve, reject) =>
					r.signal.addEventListener('abort', () => reject(r.signal.reason))
				)
		),
		req,
		direct
	);
	abort.abort(new Error('caller disconnected'));
	await expect(reading).rejects.toThrow('caller disconnected');
	expect(direct).not.toHaveBeenCalled();
});

it('retries a partial private metadata body once without combining representations', async () => {
	const broken = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"old":'));
		},
		pull(controller) {
			controller.error(new Error('metadata connection lost'));
		}
	});
	const fetch = vi.fn(async () => new Response(broken));
	const direct = vi.fn(async () => Response.json({ fresh: true }));
	const { response, value } = await readStoreMetadata(
		context(fetch),
		request(),
		direct,
		(response) => response.json()
	);
	expect(value).toEqual({ fresh: true });
	expect(response.bodyUsed).toBe(true);
	expect(fetch).toHaveBeenCalledOnce();
	expect(direct).toHaveBeenCalledOnce();
});

it('gives successful sequential cache calls their own full timeout', async () => {
	vi.useFakeTimers();
	const fetch = vi.fn(async () => {
		await new Promise((resolve) => setTimeout(resolve, 8000));
		return new Response('cached');
	});
	const direct = vi.fn(async () => new Response('direct'));
	const result = withStoreRecovery(async () => {
		const bodies = [];
		for (let i = 0; i < 3; i++)
			bodies.push(await (await readViaStore(context(fetch), request(), direct)).text());
		return bodies;
	});
	await vi.advanceTimersByTimeAsync(24_000);
	expect(await result).toEqual(['cached', 'cached', 'cached']);
	expect(fetch).toHaveBeenCalledTimes(3);
	expect(direct).not.toHaveBeenCalled();
});

it('bypasses further recovery loopbacks only after an actual transport timeout', async () => {
	vi.useFakeTimers();
	const fetch = vi.fn(() => new Promise<Response>(() => {}));
	const ctx = context(fetch);
	const direct = vi.fn(async () =>
		readViaStore(ctx, request(), async () => new Response('origin'))
	);
	const result = withStoreRecovery(() => readViaStore(ctx, request(), direct));
	await vi.advanceTimersByTimeAsync(STORE_HEADER_TIMEOUT_MS - 1);
	expect(direct).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(await (await result).text()).toBe('origin');
	expect(fetch).toHaveBeenCalledOnce();
	expect(direct).toHaveBeenCalledOnce();
});

it('does not retry a backend refusal or a failed uncached metadata retry', async () => {
	const direct = vi.fn(async () => {
		throw new Error('origin unavailable');
	});
	const refused = await readStoreMetadata(
		context(async () => new Response('busy', { status: 503 })),
		request(),
		direct,
		(response) => response.text()
	);
	expect(refused.response.status).toBe(503);
	expect(direct).not.toHaveBeenCalled();
	await expect(
		readStoreMetadata(
			context(async () => new Response('busy', { status: 503 })),
			request(),
			direct,
			async (response) => {
				await response.body?.cancel();
				throw new AdmissionError('busy', 60);
			}
		)
	).rejects.toBeInstanceOf(AdmissionError);
	expect(direct).not.toHaveBeenCalled();
	await expect(
		readStoreMetadata(
			context(async () => {
				throw new Error('cache unavailable');
			}),
			request(),
			direct,
			(response) => response.text()
		)
	).rejects.toThrow('origin unavailable');
	expect(direct).toHaveBeenCalledOnce();
});

it.each([429, 500, 503])(
	'preserves an origin %i instead of multiplying backend work',
	async (status) => {
		const direct = vi.fn();
		const response = await readViaStore(
			context(async () => new Response('busy', { status })),
			request(),
			direct
		);
		expect(response.status).toBe(status);
		expect(await response.text()).toBe('busy');
		expect(direct).not.toHaveBeenCalled();
	}
);

it('correlates slow successful headers with the store invocation without changing its URL', async () => {
	vi.useFakeTimers();
	let seen: Request | undefined;
	const result = readViaStore(
		context(async (r) => {
			seen = r;
			await new Promise((resolve) => setTimeout(resolve, 600));
			return new Response('ok', { headers: { 'CF-Cache-Status': 'MISS' } });
		}),
		request(),
		vi.fn()
	);
	await vi.advanceTimersByTimeAsync(600);
	expect(await (await result).text()).toBe('ok');
	expect(seen!.url).toBe(request().url);
	const event = vi
		.mocked(console.log)
		.mock.calls.map(([s]) => JSON.parse(s))
		.find((e) => e.event === 'nimbus.store_headers');
	expect(event).toMatchObject({
		requestId: seen!.headers.get('X-Nimbus-Store-Request'),
		status: 200,
		edge: 'MISS',
		headerMs: expect.any(Number)
	});
	expect(event.requestId).toMatch(/^[0-9a-f-]{36}$/);
});

it('bounds nested loopbacks inside an outer deadline so recovery finishes before the outer timeout', async () => {
	vi.useFakeTimers();
	const fetch = vi.fn(() => new Promise<Response>(() => {}));
	const direct = vi.fn(async () => new Response('recovered'));
	const deadlineAt = performance.now() + STORE_NARINFO_HEADER_TIMEOUT_MS - 500; // 7500 ms
	const pending = readStoreMetadata(
		context(fetch),
		new Request('https://cache.test/_proxy_upstream/hash.narinfo'),
		direct,
		(r) => r.text(),
		undefined,
		{ deadlineAt }
	);
	// Default nested reserve is 1500 ms -> header timeout is 6000 ms (not 10000 ms).
	await vi.advanceTimersByTimeAsync(5_999);
	expect(direct).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	const result = await pending;
	expect(result.value).toBe('recovered');
	expect(direct).toHaveBeenCalledOnce();
	expect(fetch).toHaveBeenCalledOnce();
});

it('skips duplicate recovery when a nested loopback exhausts its outer deadline', async () => {
	vi.useFakeTimers();
	const fetch = vi.fn(() => new Promise<Response>(() => {}));
	const direct = vi.fn(async () => new Response('late-recovery'));
	// Only 1000 ms left -> full budget goes to the loopback, leaving 0 ms for recovery.
	const deadlineAt = performance.now() + 1_000;
	const pending = expect(
		readStoreMetadata(
			context(fetch),
			new Request('https://cache.test/_proxy_upstream/hash.narinfo'),
			direct,
			(r) => r.text(),
			undefined,
			{ deadlineAt }
		)
	).rejects.toBeInstanceOf(AdmissionError);
	await vi.advanceTimersByTimeAsync(1_000);
	await pending;
	expect(direct).not.toHaveBeenCalled();
});

it('bounds nested metadata body consumption to the remaining deadline', async () => {
	vi.useFakeTimers();
	const cancel = vi.fn();
	const stalledBody = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
	const fetch = vi.fn(async () => new Response(stalledBody));
	const direct = vi.fn(async () => new Response('recovered'));
	const deadlineAt = performance.now() + 2_000;
	const pending = expect(
		readStoreMetadata(
			context(fetch),
			new Request('https://cache.test/_proxy_upstream/hash.narinfo'),
			direct,
			(r) => r.text(),
			undefined,
			{ deadlineAt }
		)
	).rejects.toBeInstanceOf(AdmissionError);
	// Fails at the 2 s deadline instead of waiting 15 s for STORE_BODY_IDLE_TIMEOUT_MS.
	await vi.advanceTimersByTimeAsync(2_000);
	await pending;
	expect(cancel).toHaveBeenCalledOnce();
	expect(direct).not.toHaveBeenCalled();
});

it('bounds slow nested direct recovery and bypass calls to the remaining deadline', async () => {
	vi.useFakeTimers();
	// Slow direct recovery after a header timeout
	const fetch = vi.fn(() => new Promise<Response>(() => {}));
	const slowDirect = vi.fn(() => new Promise<Response>(() => {}));
	const deadlineAt = performance.now() + 3_000;
	const pending = expect(
		readStoreMetadata(
			context(fetch),
			new Request('https://cache.test/_proxy_upstream/hash.narinfo'),
			slowDirect,
			(r) => r.text(),
			undefined,
			{ deadlineAt }
		)
	).rejects.toBeInstanceOf(AdmissionError);
	// Header timeout fires at 1500 ms (3000 - 1500 reserve), starting slowDirect;
	// direct recovery is cut off at the 3000 ms deadline.
	await vi.advanceTimersByTimeAsync(1_500);
	expect(slowDirect).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(1_500);
	await pending;

	// Bypass path with an already-expired deadline fails before invoking direct().
	const bypassDirect = vi.fn(async () => new Response('should-not-run'));
	await expect(
		readViaStore(undefined, request(), bypassDirect, { deadlineAt: performance.now() - 1 })
	).rejects.toBeInstanceOf(AdmissionError);
	expect(bypassDirect).not.toHaveBeenCalled();
});
