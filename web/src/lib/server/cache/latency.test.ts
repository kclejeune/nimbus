import { upstreamRefusal } from './upstream-refusal';
import { afterEach, expect, it, vi } from 'vitest';
import {
	countD1,
	countMetadataRead,
	narinfoMetadata,
	countLoopbackFallback,
	measure,
	observeRequest,
	streamObservation
} from './latency';
import type { D1Result } from '@cloudflare/workers-types';

afterEach(() => vi.restoreAllMocks());

it('appends diagnostics without moving existing Analytics Engine positions', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0);
	vi.spyOn(console, 'log').mockImplementation(() => {});
	const writeDataPoint = vi.fn();
	const env = { CACHE_METRICS: { writeDataPoint } } as unknown as App.Platform['env'];
	await observeRequest(new Request('https://cache.test/nar/abc.nar'), env, 'store', async () => {
		countLoopbackFallback();
		countD1(1, [
			{
				meta: {
					rows_read: 3,
					rows_written: 2,
					served_by_primary: true,
					served_by_region: 'ENAM',
					timings: { sql_duration_ms: 7 },
					total_attempts: 2
				}
			}
		] as D1Result[]);
		return measure(
			'manifest',
			async () => new Response('ok', { headers: { 'Content-Length': '2' } })
		);
	});
	const { blobs, doubles } = writeDataPoint.mock.calls[0][0];
	// blob7 (the D1 region) is appended after the original six.
	expect(blobs).toEqual(['latency', 'store', 'GET /nar/:file', 'NONE', 'unknown', '200', 'ENAM']);
	expect(doubles).toHaveLength(20);
	expect(doubles.slice(2, 8)).toEqual([1, 3, 2, 0, 1, 2]);
	expect(doubles[15]).toBe(1);
	expect(doubles[16]).toBeGreaterThanOrEqual(0);
	expect(doubles.slice(17)).toEqual([1, 7, 7]);
});

it('samples uploads even when a read would be skipped, and records post-header fallbacks', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0.99);
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	const env = {} as App.Platform['env'];
	await observeRequest(
		new Request('https://cache.test/_api/v1/upload-path/chunks/complete', { method: 'POST' }),
		env,
		'gateway',
		async () => {
			return new Response(null, { status: 503 });
		}
	);
	expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
		route: 'POST /_api/v1/upload-path/chunks/complete',
		status: 503
	});
	vi.spyOn(Math, 'random').mockReturnValue(0);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	let pumping!: Promise<void>;
	await observeRequest(
		new Request('https://cache.test/_nar_v2/abc.nar'),
		env,
		'store',
		async () => {
			const stream = streamObservation(2, 10);
			pumping = stream.wait(gate).then(() => {
				countLoopbackFallback();
				stream.finish('error');
			});
			return new Response();
		}
	);
	expect(JSON.parse(log.mock.calls.at(-1)![0]).loopbackFallbacks).toBe(0);
	release();
	await pumping;
	expect(error.mock.calls.map(([value]) => JSON.parse(value))).toContainEqual(
		expect.objectContaining({
			event: 'nimbus.stream',
			loopbackFallbacks: 1,
			retries: 1,
			status: 'error',
			chunks: 2,
			sampled: true
		})
	);
});

it('logs stream completion even for unsampled requests', async () => {
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	streamObservation(48, null).finish('ok');
	const event = JSON.parse(log.mock.calls.at(-1)![0]);
	expect(event).toMatchObject({ event: 'nimbus.stream', chunks: 48, sampled: false });
	expect(event).not.toHaveProperty('retries');
});

it('records the completed prefix and pipe phase when a later chunk fails', async () => {
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	const stream = streamObservation(2, 6, 'nar-hash');
	await stream.wait(Promise.resolve());
	await stream.pipe(async () => {}, 3);
	await stream.wait(Promise.resolve(), { index: 1, key: 'chunk/failed', source: 'cache' });
	await expect(
		stream.pipe(async () => {
			throw new Error('disconnected');
		}, 3)
	).rejects.toThrow('disconnected');
	stream.finish('error', new Error('disconnected', { cause: new Error('source reset') }));
	expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
		event: 'nimbus.stream.start',
		completedChunks: 0
	});
	expect(JSON.parse(error.mock.calls.at(-1)![0])).toMatchObject({
		event: 'nimbus.stream',
		status: 'error',
		completedChunks: 1,
		completedBytes: 3,
		phase: 'pipe',
		narHash: 'nar-hash',
		chunk: { index: 1, key: 'chunk/failed', source: 'cache' },
		error: 'disconnected',
		errorType: 'Error',
		errorCause: 'source reset'
	});
});

it('records request abort and range context without classifying every disconnect as cancellation', () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	const abort = new AbortController();
	const request = new Request('https://cache.test/_nar_v2/abc.nar', {
		signal: abort.signal,
		headers: { Range: 'bytes=1024-' }
	});
	const stream = streamObservation(2, 4096, 'abc', request);
	stream.finish('error', new Error('Network connection lost'));
	expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({
		requestAborted: false,
		range: 'bytes=1024-'
	});
	abort.abort(new Error('caller stopped'));
	stream.finish('error', new Error('Network connection lost'));
	expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({
		requestAborted: true,
		abortReason: 'Error: caller stopped'
	});
});

it('logs fill breakdowns and narinfo ages only in sampled JSON', async () => {
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	const req = new Request('https://cache.test/hash.narinfo');
	await observeRequest(req, {} as App.Platform['env'], 'gateway', async () => {
		countMetadataRead(false, 'candidates');
		countMetadataRead(true, 'upstreamConfig');
		const response = new Response('ok', { headers: { Age: '11', 'CF-Cache-Status': 'EXPIRED' } });
		narinfoMetadata(req, 'upstream', 'envelope', response, { bodyAgeSec: 11, envelopeAgeSec: 4 });
		return response;
	});
	expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
		edge: 'EXPIRED',
		metadataReads: { origin: 1, coalesced: 1 },
		metadataReadsByKind: {
			candidates: { origin: 1, coalesced: 0 },
			upstreamConfig: { origin: 0, coalesced: 1 }
		},
		narinfo: {
			mode: 'anonymous',
			path: 'envelope',
			source: 'upstream',
			ageSec: 11,
			bodyAgeSec: 11,
			envelopeAgeSec: 4
		}
	});
});

it('correlates probe and outcome even when the store latency sample is skipped', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(Math, 'random').mockReturnValue(0.9);
	const requestId = crypto.randomUUID();
	await observeRequest(
		new Request('https://cache.test/_proxy_upstream/x.narinfo', {
			headers: { 'X-Nimbus-Store-Request': requestId }
		}),
		{ CACHE_METRICS_SAMPLE: '10' } as App.Platform['env'],
		'store',
		async () => {
			upstreamRefusal('probe', 'probe_budget', { upstreamId: 5 });
			upstreamRefusal('outcome', 'probe_budget');
			return new Response(null, { status: 503 });
		}
	);
	expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toEqual(
		['probe', 'outcome'].map((scope) =>
			expect.objectContaining({ requestId, scope, layer: 'store', reason: 'probe_budget' })
		)
	);
});

it('only treats slow upload writes as admission pressure', async () => {
	vi.useFakeTimers();
	try {
		const { dbBatch } = await import('./db');
		const { uploadConcurrency } = await import('./d1-pressure');
		const db = {
			batch: async () => {
				vi.advanceTimersByTime(600);
				return [{ meta: { rows_written: 1, timings: { sql_duration_ms: 1 } } }];
			}
		} as unknown as import('@cloudflare/workers-types').D1Database;
		const run = (path: string) =>
			observeRequest(
				new Request('https://cache.test/' + path, { method: 'PUT' }),
				{} as App.Platform['env'],
				'gateway',
				async () => {
					await dbBatch(db, []);
					await dbBatch(db, []);
					return new Response();
				}
			);
		await run('_api/v1/cache-config');
		expect(uploadConcurrency()).toBe(8);
		await run('_api/v1/upload-path');
		expect(uploadConcurrency()).toBe(4);
	} finally {
		vi.useRealTimers();
	}
});
