// Run against real native streams; Vitest's Node environment has no
// FixedLengthStream or readAtLeast. --benchmark also compares 64 MiB forwarding.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const { outputFiles } = await build({
	entryPoints: [fileURLToPath(new URL('./fixtures/store-transport-worker.ts', import.meta.url))],
	bundle: true,
	format: 'esm',
	platform: 'browser',
	external: ['node:*', 'cloudflare:workers'],
	write: false
});
const mf = new Miniflare(
	convertV4MiniflareOptions({
		modules: true,
		script: outputFiles[0].text,
		compatibilityDate: '2026-10-10',
		compatibilityFlags: ['nodejs_compat'],
		cf: false,
		d1Databases: { ATTIC_DB: 'gc-pacing-fixture' },
		telemetry: { enabled: false }
	})
);
const stats = async () => (await mf.dispatchFetch('https://cache.test/stats')).json();
const stream = async (size, mode = '') =>
	fetch(new URL(`/_nar_v2/fixture.nar?size=${size}&mode=${mode}`, await mf.ready));

try {
	const boundary = 200 * 1024 * 1024;
	const resumed = await fetch(new URL('/large-range', await mf.ready), {
		headers: { Range: `bytes=${boundary - 2}-${boundary + 2}` }
	});
	assert.equal(resumed.status, 206);
	assert.equal(resumed.headers.get('Content-Length'), '5');
	assert.equal(
		resumed.headers.get('Content-Range'),
		`bytes ${boundary - 2}-${boundary + 2}/${boundary * 3}`
	);
	assert.deepEqual(Buffer.from(await resumed.arrayBuffer()), Buffer.from([1, 1, 2, 2, 2]));
	// Native D1 requires its own statements in batch(), including bound ones.
	assert.deepEqual(await (await mf.dispatchFetch('https://cache.test/gc-pacing')).json(), {
		n: 8,
		statements: 4
	});
	// Distinct HTTP requests must await only their own I/O, even when sharing
	// a completed metadata result. Node tests cannot enforce this Workers rule.
	const base = await mf.ready;
	assert.equal(await (await fetch(new URL('/candidate-setup', base))).json(), true);
	const candidates = await Promise.all(
		Array.from({ length: 24 }, async (_, i) =>
			(await fetch(new URL('/candidate?hash=' + i, base))).json()
		)
	);
	assert.deepEqual(
		candidates,
		Array.from({ length: 24 }, (_, i) => [(i % 2) + 1])
	);
	const statements = await (await fetch(new URL('/candidate-count', base))).json();
	assert.ok(
		statements > 0 && statements <= 4,
		`expected batching across requests, got ${statements} statements`
	);
	const hedgedUrl = new URL('/hedged-read', await mf.ready);
	const hedged = await Promise.all(Array.from({ length: 6 }, () => fetch(hedgedUrl)));
	assert.deepEqual(
		await Promise.all(hedged.map((r) => r.json())),
		Array(6).fill({ value: 'primary' })
	);
	let hedgeStats;
	for (let i = 0; i < 50; i++) {
		hedgeStats = await (await fetch(new URL('/hedge-stats', await mf.ready))).json();
		if (hedgeStats.pendingReplicas === 0) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.equal(hedgeStats.pendingReplicas, 0);
	assert.equal(hedgeStats.maxActive, 1);
	assert.equal(hedgeStats.starts.length, 6);
	for (let i = 1; i < hedgeStats.starts.length; i++)
		assert.ok(hedgeStats.starts[i] - hedgeStats.starts[i - 1] >= 250);
	const coalescedUrl = new URL('/coalesced-read', await mf.ready);
	const readers = await Promise.all(Array.from({ length: 6 }, () => fetch(coalescedUrl)));
	assert.ok(readers.every((r) => r.status === 200));
	assert.deepEqual(await Promise.all(readers.map((r) => r.json())), Array(6).fill({ value: 1 }));
	assert.deepEqual(await (await fetch(coalescedUrl)).json(), { value: 2 });
	const failingUrl = new URL('/coalesced-read?key=failed&fail=1', await mf.ready);
	const failures = await Promise.all(Array.from({ length: 6 }, () => fetch(failingUrl)));
	assert.ok(failures.every((r) => r.status === 503));
	await Promise.all(failures.map((r) => r.text()));
	assert.deepEqual(
		await (await fetch(new URL('/coalesced-read?key=failed', await mf.ready))).json(),
		{ value: 4 }
	);
	assert.equal((await stats()).activeTimers, 0);
	// A real loopback that ignores abort must not follow an abandoned probe
	// with a primary write. Its explicit deadline also rejects a queued start.
	const touch = await fetch(new URL('/slow-touch', await mf.ready));
	assert.equal(touch.status, 503);
	assert.equal(await touch.text(), 'deferred');
	await new Promise((resolve) => setTimeout(resolve, 400));
	assert.deepEqual(await (await mf.dispatchFetch('https://cache.test/touch-stats')).json(), {
		touchProbes: 1,
		touchWrites: 0
	});
	// The gateway backoff is five seconds; the origin deadline test runs after it.
	await new Promise((resolve) => setTimeout(resolve, 5_000));
	const late = await fetch(new URL('/slow-touch?late', await mf.ready));
	assert.equal(late.status, 503);
	await late.text();
	await new Promise((resolve) => setTimeout(resolve, 400));
	assert.deepEqual(await (await mf.dispatchFetch('https://cache.test/touch-stats')).json(), {
		touchProbes: 1,
		touchWrites: 0
	});
	// An invocation can end without settling its lease. An uncached recovery
	// in another real request must not join that abandoned fill.
	assert.equal(await (await fetch(new URL('/abandon-fill', await mf.ready))).text(), 'registered');
	const recovered = await fetch(new URL('/recover-fill', await mf.ready), {
		signal: AbortSignal.timeout(5_000)
	});
	assert.equal(recovered.status, 200);
	assert.deepEqual(await recovered.json(), { value: 42 });
	// The completion collector uses native batching into its output buffer.
	// Incorrect size hints must still trim/grow and enforce the byte limit.
	for (const [size, hint] of [
		[65535, 65535],
		[65536, 65536],
		[131089, 131089],
		[131089, 65536],
		[65536, 131072],
		[17, 0]
	]) {
		const response = await stream(size, `collect&hint=${hint}`);
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.alloc(size, 42));
		const result = await stats();
		assert.equal(result.activeTimers, 0);
		assert.equal(result.timers, 1);
		assert.equal(result.collectedBytes, size);
		if (hint === size) assert.ok(result.batchReads <= Math.ceil(size / 65536) + 1);
	}
	assert.equal((await stream(65537, 'collect&hint=65536&limit=65536')).status, 413);
	assert.equal((await stats()).activeTimers, 0);
	for (const size of [65535, 65536, 131071, 131072, 2 * 131072 + 17]) {
		const response = await stream(size);
		assert.equal(response.status, 200);
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.alloc(size, 42));
		const result = await stats();
		// Miniflare's HTTP frontend strips Content-Length. Check the actual
		// worker response's headers and exercise native length enforcement below.
		assert.equal(result.headersSeen['content-length'], String(size));
		assert.equal(result.activeTimers, 0);
		assert.equal(result.timers, 2);
		if (size < 65536) {
			assert.equal(result.batchReads, 0);
		} else {
			assert.deepEqual(result.readConfig, { min: 65536, capacity: 131072 });
			// Native reads may opportunistically fill more than the minimum.
			assert.ok(result.batchReads >= Math.ceil(size / 131072) + 1);
			assert.ok(result.batchReads <= Math.ceil(size / 65536) + 1);
		}
	}
	const range = await stream(65537, 'range');
	assert.equal(range.status, 206);
	assert.equal(range.headers.get('Content-Range'), 'bytes 0-65536/65538');
	assert.deepEqual(Buffer.from(await range.arrayBuffer()), Buffer.alloc(65537, 42));
	assert.equal((await stats()).activeTimers, 0);
	await assert.rejects(async () => (await stream(131072, 'truncated')).arrayBuffer());
	const truncated = await stats();
	assert.equal(truncated.activeTimers, 0);
	assert.equal(truncated.diagnostic.error, 'Cached response body ended before Content-Length');
	assert.equal(truncated.diagnostic.bytes, 131071);

	await assert.rejects(async () => (await stream(131072, 'error')).arrayBuffer());
	const broken = await stats();
	assert.equal(broken.activeTimers, 0);
	assert.equal(broken.diagnostic.error, 'fixture source disconnected');
	await assert.rejects(async () => (await stream(131072, 'stall')).arrayBuffer());
	const stopped = await stats();
	assert.equal(stopped.activeTimers, 0);
	assert.equal(stopped.cancelled, true);
	assert.equal(stopped.diagnostic.reason, 'body_timeout');
	assert.equal(stopped.diagnostic.bytes, 65536);
	assert.equal(stopped.diagnostic.batchBytes, 65536);
	assert.equal(stopped.diagnostic.bufferBytes, 131072);
	assert.ok(stopped.diagnostic.pendingReadMs >= 15000);

	if (process.argv.includes('--benchmark')) {
		for (const mode of ['collect-plain', 'collect']) {
			for (let run = 0; run < 3; run++) {
				const started = performance.now();
				const size = 8 * 1024 * 1024;
				const response = await stream(size, mode);
				assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.alloc(size, 42));
				console.log(
					JSON.stringify({
						mode,
						run,
						ms: Math.round(performance.now() - started),
						...(await stats())
					})
				);
			}
		}
		for (const mode of ['native', 'guarded']) {
			for (let run = 0; run < 3; run++) {
				const size = 64 * 1024 * 1024;
				const started = performance.now();
				const response = await stream(size, mode);
				assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.alloc(size, 42));
				console.log(
					JSON.stringify({
						mode,
						run,
						ms: Math.round(performance.now() - started),
						...(await stats())
					})
				);
			}
		}
	}
	console.log('Native store transport checks passed.');
} finally {
	await mf.dispose();
}
