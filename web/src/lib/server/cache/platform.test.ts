import { describe, expect, it, vi } from 'vitest';
import { mapConcurrent, MemoryBudget, readAll, Semaphore, withSlot } from './platform';
import { BODY_IDLE_TIMEOUT_MS, BODY_MAX_DURATION_MS } from '../request-body';

describe('Semaphore', () => {
	it('bounds concurrency and lets every waiter through', async () => {
		const sem = new Semaphore(2);
		let active = 0;
		let peak = 0;
		const task = () =>
			withSlot(sem, async () => {
				active++;
				peak = Math.max(peak, active);
				await new Promise((r) => setTimeout(r, 10));
				active--;
			});
		await Promise.all(Array.from({ length: 8 }, task));
		expect(peak).toBeLessThanOrEqual(2);
		expect(active).toBe(0);
	});

	it('releases the slot when fn throws', async () => {
		const sem = new Semaphore(1);
		await expect(withSlot(sem, () => Promise.reject(new Error('x')))).rejects.toThrow('x');
		// Only resolves if the slot was released.
		await withSlot(sem, async () => {});
	});
});

describe('mapConcurrent', () => {
	it('preserves input order in the results', async () => {
		const results = await mapConcurrent([3, 1, 2], 2, async (n) => {
			await new Promise((r) => setTimeout(r, n * 5));
			return n * 10;
		});
		expect(results).toEqual([30, 10, 20]);
	});

	it('bounds concurrency with rolling admission', async () => {
		let active = 0;
		let peak = 0;
		await mapConcurrent(
			Array.from({ length: 10 }, (_, i) => i),
			3,
			async () => {
				active++;
				peak = Math.max(peak, active);
				await new Promise((r) => setTimeout(r, 5));
				active--;
			}
		);
		expect(peak).toBeLessThanOrEqual(3);
		expect(active).toBe(0);
	});

	it('handles an empty list and a limit above the item count', async () => {
		expect(await mapConcurrent([], 4, async (n) => n)).toEqual([]);
		expect(await mapConcurrent([1], 4, async (n) => n + 1)).toEqual([2]);
	});

	it('stops admitting new items after a failure', async () => {
		const started: number[] = [];
		await expect(
			mapConcurrent([1, 2, 3, 4], 1, async (n) => {
				started.push(n);
				if (n === 2) throw new Error('boom');
			})
		).rejects.toThrow('boom');
		expect(started).toEqual([1, 2]);
	});

	it('propagates a rejection after in-flight tasks settle', async () => {
		let completed = 0;
		await expect(
			mapConcurrent([1, 2, 3], 2, async (n) => {
				if (n === 1) throw new Error('boom');
				await new Promise((r) => setTimeout(r, 5));
				completed++;
			})
		).rejects.toThrow('boom');
		// The other worker's tasks were not abandoned mid-flight.
		expect(completed).toBeGreaterThan(0);
	});
});

it.each([undefined, 0, 2, 6, 20])(
	'bounds body bytes independently of a size hint (%s)',
	async (size) => {
		const source = () =>
			new ReadableStream<Uint8Array>({
				start(c) {
					c.enqueue(new Uint8Array([1, 2]));
					c.enqueue(new Uint8Array([3, 4, 5, 6]));
					c.close();
				}
			});
		const body = source();
		const bytes = await readAll(body, 10, size);
		expect(bytes).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
		expect(bytes!.buffer.byteLength).toBe(6);
		expect(body.locked).toBe(false);
		const oversized = source();
		expect(await readAll(oversized, 5, size)).toBe(null);
		expect(oversized.locked).toBe(false);
	}
);

it('releases a body reader after a transfer error', async () => {
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			c.error(new Error('disconnected'));
		}
	});
	await expect(readAll(body, 10, 10)).rejects.toThrow('disconnected');
	expect(body.locked).toBe(false);
});

it.each([false, true])(
	'reports cumulative source bytes for default/BYOB readers, BYOB=%s',
	async (byob) => {
		const source = {
			start(
				controller: ReadableStreamDefaultController<Uint8Array> | ReadableByteStreamController
			) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.enqueue(new Uint8Array([3, 4, 5, 6]));
				controller.close();
			}
		};
		const body = byob
			? new ReadableStream({ ...source, type: 'bytes' })
			: new ReadableStream(source);
		const onProgress = vi.fn();
		expect(await readAll(body, 10, 6, { onProgress })).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
		const bytes = onProgress.mock.calls.map(([total]) => total);
		expect(bytes.at(-1)).toBe(6);
		expect(bytes.every((total, index) => index === 0 || total > bytes[index - 1])).toBe(true);
	}
);

it('observes current reservations and live waiters without changing admission', async () => {
	vi.useFakeTimers();
	try {
		const budget = new MemoryBudget(64, 2);
		expect(budget.tryAcquire(32)).toBe(true);
		const waiting = budget.acquireBounded(64, 2, 100);
		expect(budget.snapshot()).toEqual({
			totalBytes: 64,
			usedBytes: 32,
			active: 1,
			maxActive: 2,
			queued: 1
		});
		budget.shrink(32, 16);
		expect(budget.snapshot().usedBytes).toBe(16);
		budget.release(16);
		await vi.advanceTimersByTimeAsync(50);
		expect(await waiting).toBe(true);
		expect(budget.snapshot()).toEqual({
			totalBytes: 64,
			usedBytes: 64,
			active: 1,
			maxActive: 2,
			queued: 0
		});
		budget.release(64);
		expect(budget.snapshot().usedBytes).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it.each([0, 2, 6, 10])('preserves bytes across BYOB transfers with size hint %s', async (size) => {
	const source = () =>
		new ReadableStream<Uint8Array>({
			type: 'bytes',
			start(c) {
				c.enqueue(new Uint8Array([1, 2]));
				c.enqueue(new Uint8Array([3, 4, 5, 6]));
				c.close();
			}
		});
	const body = source();
	const bytes = await readAll(body, 10, size);
	expect(bytes).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
	expect(bytes!.buffer.byteLength).toBe(6);
	expect(body.locked).toBe(false);
	const oversized = source();
	expect(await readAll(oversized, 5, Math.min(size, 5))).toBe(null);
	expect(oversized.locked).toBe(false);
});

it('cancels an idle BYOB read without keeping the reader locked', async () => {
	vi.useFakeTimers();
	try {
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({ type: 'bytes', cancel });
		const reading = readAll(body, 10, 10);
		const failed = expect(reading).rejects.toThrow('Request body stalled');
		await vi.advanceTimersByTimeAsync(BODY_IDLE_TIMEOUT_MS);
		await failed;
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	} finally {
		vi.useRealTimers();
	}
});

it('uses one watchdog for a collected body fragmented into many reads', async () => {
	const timer = vi.spyOn(globalThis, 'setTimeout');
	let remaining = 1000;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (remaining-- > 0) controller.enqueue(new Uint8Array([42]));
			else controller.close();
		}
	});
	try {
		expect(await readAll(body, 1000, 1000)).toEqual(new Uint8Array(1000).fill(42));
		expect(timer).toHaveBeenCalledOnce();
	} finally {
		timer.mockRestore();
	}
});

it('aborts buffered read-ahead even if cancellation never completes', async () => {
	const abort = new AbortController();
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	const body = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
	const reading = readAll(body, 10, 10, { signal: abort.signal });
	const failed = expect(reading).rejects.toThrow('verification stopped');
	abort.abort(new Error('verification stopped'));
	await failed;
	expect(body.locked).toBe(false);
	expect(cancel).toHaveBeenCalledOnce();
});

it('keeps the absolute body deadline while a sender makes regular progress', async () => {
	vi.useFakeTimers();
	try {
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
			cancel
		});
		const reading = readAll(body, 100);
		const failed = expect(reading).rejects.toThrow('Request body deadline exceeded');
		for (let i = 0; i < 20; i++) {
			await vi.advanceTimersByTimeAsync(BODY_IDLE_TIMEOUT_MS - 1000);
			controller.enqueue(new Uint8Array([1]));
		}
		await vi.advanceTimersByTimeAsync(BODY_MAX_DURATION_MS - 20 * (BODY_IDLE_TIMEOUT_MS - 1000));
		await failed;
		expect(body.locked).toBe(false);
		expect(cancel).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it.each([false, true])(
	'rejects a custom abort signal with no reason (already aborted: %s)',
	async (alreadyAborted) => {
		const signal = Object.assign(new EventTarget(), {
			aborted: alreadyAborted,
			reason: undefined
		}) as unknown as AbortSignal;
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
		const reading = readAll(body, 10, 10, { signal });
		const failed = expect(reading).rejects.toMatchObject({ name: 'AbortError' });
		if (!alreadyAborted) signal.dispatchEvent(new Event('abort'));
		await failed;
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	}
);

it('admits a contiguous FIFO prefix in parallel without starving a large head waiter', async () => {
	vi.useFakeTimers();
	try {
		const budget = new MemoryBudget(64, 4);
		expect(budget.tryAcquire(64)).toBe(true);
		const largeHead = budget.acquireBounded(48, 4, 1_000);
		const smallSecond = budget.acquireBounded(8, 4, 1_000);
		// Releasing 16 bytes fits smallSecond alone, but largeHead needs 48 -> must not starve.
		budget.shrink(64, 48);
		await vi.advanceTimersByTimeAsync(100);
		expect(budget.snapshot()).toMatchObject({ active: 1, queued: 2 });
		// Releasing the remaining 48 frees 64 >= 48 + 8 -> both fit and acquire cleanly.
		budget.release(48);
		await vi.advanceTimersByTimeAsync(100);
		expect(await Promise.all([largeHead, smallSecond])).toEqual([true, true]);
		expect(budget.snapshot()).toMatchObject({ usedBytes: 56, active: 2, queued: 0 });
		budget.release(48);
		budget.release(8);
	} finally {
		vi.useRealTimers();
	}
});

it('evicts a silent disconnected head waiter well before a long deadline', () => {
	vi.useFakeTimers();
	try {
		const budget = new MemoryBudget(64, 2);
		expect(budget.tryAcquire(64)).toBe(true);
		// Simulate an abandoned waiter whose timer never fires again.
		(
			budget as unknown as { queue: { deadline: number; lastSeen: number; weight: number }[] }
		).queue.push({
			deadline: Date.now() + 30_000,
			lastSeen: Date.now(),
			weight: 32
		});
		budget.release(64);
		// Before stale threshold, dead head blocks tryAcquire.
		expect(budget.tryAcquire(32)).toBe(false);
		vi.setSystemTime(Date.now() + 2_000);
		// Once silent past STALE_WAITER_MS, head is dropped and budget is freed.
		expect(budget.tryAcquire(32)).toBe(true);
		budget.release(32);
	} finally {
		vi.useRealTimers();
	}
});

it('does not admit a waiter whose deadline elapsed behind a live head', async () => {
	vi.useFakeTimers();
	try {
		const budget = new MemoryBudget(64, 4);
		expect(budget.tryAcquire(64)).toBe(true);
		const liveHead = budget.acquireBounded(32, 4, 1_000);
		const expiring = budget.acquireBounded(8, 4, 20);
		await vi.advanceTimersByTimeAsync(15);
		budget.release(64);
		// Jump past expiring's deadline before its next poll wakes.
		vi.setSystemTime(Date.now() + 10);
		await vi.advanceTimersByTimeAsync(50);
		expect(await liveHead).toBe(true);
		expect(await expiring).toBe(false);
		budget.release(32);
	} finally {
		vi.useRealTimers();
	}
});

it('reduces new upload admissions after repeated slow writes and recovers without evicting holders', async () => {
	vi.useFakeTimers();
	try {
		const { uploadConcurrency, noteWriteLatency } = await import('./d1-pressure');
		const memory = new MemoryBudget(100, 8, uploadConcurrency);
		for (let i = 0; i < 5; i++) expect(memory.tryAcquire(1)).toBe(true);
		noteWriteLatency(600, 550);
		noteWriteLatency(600, 1);
		expect(memory.snapshot().maxActive).toBe(8);
		noteWriteLatency(700, 1);
		expect(memory.snapshot().maxActive).toBe(8);
		vi.advanceTimersByTime(2500);
		noteWriteLatency(2500, 1);
		expect(memory.snapshot()).toMatchObject({ active: 5, maxActive: 4 });
		expect(memory.tryAcquire(1)).toBe(false);
		const next = memory.acquireBounded(1, 10, 2000);
		await vi.advanceTimersByTimeAsync(999);
		expect(memory.snapshot().active).toBe(5);
		await vi.advanceTimersByTimeAsync(101);
		expect(await next).toBe(true);
		expect(memory.snapshot()).toMatchObject({ active: 6, maxActive: 8 });
	} finally {
		vi.useRealTimers();
	}
});
