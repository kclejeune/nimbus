import { AdmissionError } from './admission';
import { countLoopbackFallback, STORE_REQUEST_ID_HEADER } from './latency';
import { BODY_READ_BYTES, withinMs, type BatchReader, type ExecutionContext } from './platform';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withSpan } from './tracing';
import { d1OverloadDelay } from './d1-pressure';

// Leave room for upstream probes' five-second timeout and normal backend
// work, but bound the 60–70 s caching-pipeline stalls seen in production.
// Only one uncached attempt follows, with normal backend admission intact.
export const STORE_HEADER_TIMEOUT_MS = 10_000;
// Nov 18 metadata p99 was ~1.3 s; a failed loopback still cost 10 s before
// recovery. Keep a larger allowance where an upstream probe can take 5 s.
export const STORE_METADATA_HEADER_TIMEOUT_MS = 3_000;
export const STORE_NARINFO_HEADER_TIMEOUT_MS = 8_000;
export const STORE_BEST_EFFORT_TIMEOUT_MS = 1_000;
export const STORE_BODY_IDLE_TIMEOUT_MS = 15_000;
/** Time reserved after a nested header timeout for one uncached recovery. */
const NESTED_RECOVERY_RESERVE_MS = 1_500;
/** Below this much remaining time an uncached recovery cannot finish. */
const MIN_RECOVERY_BUDGET_MS = 500;
export interface StoreReadOptions {
	/** Absolute performance.now() deadline propagated from an enclosing store
	 * call so nested loopbacks never outlive their caller's timeout. */
	deadlineAt?: number;
}
/** Deadline for loopbacks nested inside an enclosing store call whose own
 * header timeout is `outerTimeoutMs`: stops one recovery budget short so the
 * nested read recovers before the gateway times out the whole envelope. */
export const nestedDeadlineAt = (outerTimeoutMs: number): number =>
	performance.now() + outerTimeoutMs - MIN_RECOVERY_BUDGET_MS;
const recoveryBudgetExhausted = (deadlineAt: number | undefined): boolean =>
	deadlineAt !== undefined && deadlineAt - performance.now() < MIN_RECOVERY_BUDGET_MS;

async function withDeadline<T>(
	op: Promise<T>,
	deadlineAt: number | undefined,
	onTimeout?: () => void
): Promise<T> {
	if (deadlineAt === undefined) return op;
	const remaining = deadlineAt - performance.now();
	if (remaining <= 0) {
		onTimeout?.();
		void op.catch(() => {});
		throw new AdmissionError('Cached store deadline exceeded; retry shortly', 2);
	}
	const result = await withinMs(op, remaining);
	if (result === undefined) {
		onTimeout?.();
		void op.catch(() => {});
		throw new AdmissionError('Cached store deadline exceeded; retry shortly', 2);
	}
	return result;
}

function directWithinDeadline(
	direct: () => Promise<Response>,
	deadlineAt: number | undefined
): Promise<Response> {
	if (deadlineAt === undefined) return direct();
	if (deadlineAt - performance.now() <= 0) {
		return Promise.reject(new AdmissionError('Cached store deadline exceeded; retry shortly', 2));
	}
	const pending = direct();
	return withDeadline(pending, deadlineAt, () => {
		void pending.then(cancelStoreBody, () => {});
	});
}
const BODY_READ_BUFFER_BYTES = 128 * 1024;
interface Recovery {
	bypass: boolean;
}
const recovery = new AsyncLocalStorage<Recovery>();

/** These statuses are minted by the caching pipeline, never by CachedStore.
 * Keep origin refusals (especially 429/503 admission) out of recovery. */
export const isStoreTransportFailure = (status: number): boolean =>
	status === 502 || status === 520;
export { STORE_REQUEST_ID_HEADER };

/** A failed transport bypasses further loopbacks in this recovery path.
 * Successful calls never consume another call's timeout or cache access. */
export function withStoreRecovery<T>(op: () => T): T {
	if (recovery.getStore()) return op();
	return recovery.run({ bypass: false }, op);
}

/** Origin recovery must not rejoin work owned by the failed loopback. */
export function isStoreRecoveryBypassed(): boolean {
	return recovery.getStore()?.bypass === true;
}

/** Cleanup must not make the fallback wait for the same broken transport. */
export function cancelStoreBody(response: Response | undefined): void {
	void response?.body?.cancel().catch(() => {});
}

function diagnostic(request: Request, phase: string, details: Record<string, unknown>): void {
	const log = phase === 'body' ? console.error : console.warn;
	log(
		JSON.stringify({
			event: 'nimbus.store_transport',
			path: new URL(request.url).pathname,
			phase,
			...details
		})
	);
}

/** Bound source reads, never time spent waiting on downstream backpressure.
 * Large native bodies fill at least 64 KiB into a 128 KiB buffer: available
 * bytes above the minimum save callbacks without waiting for the full buffer.
 * Fifteen seconds to meet the minimum is the progress floor for the internal
 * store transport, independent of the client's download speed. EOF flushes
 * a short final batch. Small bodies and non-native streams read normally.
 * Once bytes have escaped, aborting the transfer lets Nix retry safely; a
 * second representation must never be spliced onto a partial compressed NAR.
 * This cannot detect a stall between Cloudflare's edge and the client after
 * the Worker has already handed over all bytes.
 */
export function guardBody(
	response: Response,
	request: Request,
	abort: AbortController,
	deadlineAt?: number
): Response {
	if (!response.body) return response;
	const length = response.headers.get('Content-Length');
	const expected =
		length !== null && /^\d+$/.test(length) && Number.isSafeInteger(Number(length))
			? Number(length)
			: null;
	let batch: BatchReader | undefined;
	if (expected !== null && expected >= BODY_READ_BYTES) {
		try {
			const byob = response.body.getReader({ mode: 'byob' }) as BatchReader;
			if (typeof byob.readAtLeast === 'function') batch = byob;
			else byob.releaseLock();
		} catch {
			// Ordinary JS streams (including Node fixtures) are not byte streams.
		}
	}
	const reader = batch ?? response.body.getReader();
	const started = performance.now();
	let finished = false;
	let bytes = 0;
	let reads = 0;
	let readMs = 0;
	let maxReadMs = 0;
	let maxDownstreamMs = 0;
	let lastReadAt = started;
	let readingSince: number | undefined;
	let bodyPhase: 'read' | 'downstream' | 'eof' = 'downstream';
	let timer: ReturnType<typeof setTimeout> | undefined;
	let controller: ReadableStreamDefaultController<Uint8Array>;
	const details = () => ({
		range: request.headers.get('Range'),
		contentRange: response.headers.get('Content-Range'),
		requestAborted: request.signal.aborted,
		abortReason: request.signal.aborted ? String(request.signal.reason) : undefined,
		bytes,
		expectedBytes: length,
		edge: response.headers.get('CF-Cache-Status'),
		ms: performance.now() - started,
		reads,
		batchBytes: batch ? BODY_READ_BYTES : 0,
		bufferBytes: batch ? BODY_READ_BUFFER_BYTES : 0,
		readMs,
		maxReadMs,
		maxDownstreamMs,
		bodyPhase,
		pendingReadMs: readingSince === undefined ? 0 : performance.now() - readingSince
	});
	const logBody = (status: 'ok' | 'cancelled') => {
		if (bytes < 64 * 1024 * 1024 && (expected ?? 0) < 64 * 1024 * 1024) return;
		console.log(
			JSON.stringify({
				event: 'nimbus.body',
				status,
				path: new URL(request.url).pathname,
				...details()
			})
		);
	};
	const finish = () => {
		finished = true;
		clearTimeout(timer);
		request.signal.removeEventListener('abort', aborted);
	};
	const stop = (reason: unknown) => {
		if (finished) return;
		finish();
		// Cancel the invocation as well as the body: a broken stream transport
		// may never finish its cancellation handshake. Neither cleanup may hold
		// the reader lock or delay the caller's failure.
		abort.abort(reason);
		void reader.cancel(reason).catch(() => {});
		reader.releaseLock();
	};
	const cancel = (reason: unknown) => {
		if (finished) return;
		logBody('cancelled');
		// Skip tiny non-aborted disposals (e.g. disposeLoopback on 404 bodies).
		if (bytes >= BODY_READ_BYTES || (expected ?? 0) >= BODY_READ_BYTES || request.signal.aborted) {
			console.log(
				JSON.stringify({
					event: 'nimbus.body.cancel',
					path: new URL(request.url).pathname,
					...details(),
					reason: String(reason)
				})
			);
		}
		stop(reason);
	};
	const fail = (error: unknown, reason = 'body_error') => {
		if (finished) return;
		diagnostic(request, 'body', {
			...details(),
			reason,
			error: error instanceof Error ? error.message : String(error)
		});
		controller.error(error);
		stop(error);
	};
	const aborted = () => {
		if (finished) return;
		controller.error(request.signal.reason);
		cancel(request.signal.reason);
	};
	// One watchdog follows the pending read. Updating a timestamp is much
	// cheaper than creating and clearing a timer plus Promise.race for every
	// network fragment. A pending downstream pull/write never counts as idle.
	const idleBudgetMs = (now: number): number => {
		const idleRemaining = STORE_BODY_IDLE_TIMEOUT_MS - (now - (readingSince ?? now));
		return deadlineAt === undefined ? idleRemaining : Math.min(idleRemaining, deadlineAt - now);
	};
	const checkIdle = () => {
		timer = undefined;
		if (finished || readingSince === undefined) return;
		const remaining = idleBudgetMs(performance.now());
		if (remaining > 0) timer = setTimeout(checkIdle, remaining);
		else fail(new AdmissionError('Cached response body stalled; retry shortly', 2), 'body_timeout');
	};
	const source = {
		start(c: typeof controller) {
			controller = c;
			request.signal.addEventListener('abort', aborted, { once: true });
			if (request.signal.aborted) aborted();
		},
		async pull() {
			if (finished) return;
			try {
				const now = performance.now();
				maxDownstreamMs = Math.max(maxDownstreamMs, now - lastReadAt);
				readingSince = now;
				bodyPhase = 'read';
				if (timer === undefined) {
					const budget = idleBudgetMs(now);
					if (budget <= 0) {
						fail(
							new AdmissionError('Cached response body stalled; retry shortly', 2),
							'body_timeout'
						);
						return;
					}
					timer = setTimeout(checkIdle, budget);
				}
				// read() often yields tiny network fragments even with a large
				// BYOB buffer. Let the native reader assemble a bounded batch,
				// avoiding a JS continuation and forwarding copy per fragment.
				const next = batch
					? await batch.readAtLeast(BODY_READ_BYTES, new Uint8Array(BODY_READ_BUFFER_BYTES))
					: await (reader as ReadableStreamDefaultReader<Uint8Array>).read();
				const ended = performance.now();
				const elapsed = ended - now;
				readMs += elapsed;
				maxReadMs = Math.max(maxReadMs, elapsed);
				lastReadAt = ended;
				readingSince = undefined;
				bodyPhase = next.done ? 'eof' : 'downstream';
				reads++;
				if (finished) return;
				if (next.done) {
					if (expected !== null && bytes !== expected)
						throw new Error('Cached response body ended before Content-Length');
					finish();
					reader.releaseLock();
					controller.close();
					logBody('ok');
				} else {
					bytes += next.value.byteLength;
					if (expected !== null && bytes > expected)
						throw new Error('Cached response body exceeded Content-Length');
					controller.enqueue(next.value);
				}
			} catch (error) {
				fail(error);
			}
		},
		cancel
	};
	const body = new ReadableStream<Uint8Array>(
		source,
		// No read or timeout starts until a consumer asks for bytes.
		{ highWaterMark: 0 }
	);
	// Workerd strips Content-Length from a JS stream, even when copied from
	// the original response. Preserve wire length and truncated-body detection
	// using the native fixed-length stream (unavailable in the Node tests).
	const FixedLength = (
		globalThis as unknown as {
			FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
		}
	).FixedLengthStream;
	if (FixedLength && expected !== null) {
		const { readable, writable } = new FixedLength(expected);
		void body.pipeTo(writable).catch(() => {});
		return new Response(readable, response);
	}
	return new Response(body, response);
}

/** Gateway-only transport protection. Authorization precedes this call and
 * the direct callback retains normal backend admission and visibility checks.
 */
export async function readViaStore(
	ctx: ExecutionContext | undefined,
	request: Request,
	direct: () => Promise<Response>,
	options?: StoreReadOptions
): Promise<Response> {
	return withStoreRecovery(() => readStore(ctx, request, direct, false, options));
}

/** Optional bookkeeping must not retry a failed loopback against D1. A local
 * deployment without the store binding can still execute its single attempt. */
export function readBestEffortViaStore(
	ctx: ExecutionContext | undefined,
	request: Request,
	direct: () => Promise<Response>
): Promise<Response> {
	return withStoreRecovery(() => readStore(ctx, request, direct, true));
}

async function readStore(
	ctx: ExecutionContext | undefined,
	request: Request,
	direct: () => Promise<Response>,
	bestEffort = false,
	options?: StoreReadOptions
): Promise<Response> {
	const store = ctx?.exports?.CachedStore;
	const state = recovery.getStore()!;
	const started = performance.now();
	const deadlineAt = options?.deadlineAt;
	if (!bestEffort && deadlineAt !== undefined && deadlineAt - started <= 0) {
		throw new AdmissionError('Cached store deadline exceeded; retry shortly', 2);
	}
	if (bestEffort && state.bypass)
		throw new AdmissionError('Best-effort store work deferred during recovery', 5);
	if (!store || state.bypass) return directWithinDeadline(direct, deadlineAt);
	const abort = new AbortController();
	const signal = AbortSignal.any([request.signal, abort.signal]);
	const internal = new Request(request, { signal });
	const requestId = crypto.randomUUID();
	internal.headers.set(STORE_REQUEST_ID_HEADER, requestId);
	const pending = store.fetch(internal);
	const path = new URL(request.url).pathname;
	let timeoutMs = bestEffort
		? STORE_BEST_EFFORT_TIMEOUT_MS
		: d1OverloadDelay() > 0
			? STORE_HEADER_TIMEOUT_MS
			: path.startsWith('/_anonymous_narinfo_v2/')
				? STORE_NARINFO_HEADER_TIMEOUT_MS
				: /^\/_(?:meta|visibility|upstream_config|manifest)\//.test(path)
					? STORE_METADATA_HEADER_TIMEOUT_MS
					: STORE_HEADER_TIMEOUT_MS;
	if (!bestEffort && deadlineAt !== undefined) {
		const remaining = deadlineAt - started;
		const nestedCap =
			remaining > NESTED_RECOVERY_RESERVE_MS + MIN_RECOVERY_BUDGET_MS
				? remaining - NESTED_RECOVERY_RESERVE_MS
				: Math.max(1, remaining);
		timeoutMs = Math.min(timeoutMs, nestedCap);
	}
	const maxTimeoutMs =
		deadlineAt !== undefined
			? Math.min(
					STORE_HEADER_TIMEOUT_MS,
					Math.max(timeoutMs, deadlineAt - started - MIN_RECOVERY_BUDGET_MS)
				)
			: STORE_HEADER_TIMEOUT_MS;
	// Transport exceptions retain the caller's existing recovery policy (the
	// combined narinfo route retries through separate cached metadata/body reads).
	const response = await withSpan(ctx, 'store loopback headers', async (span) => {
		span?.setAttribute('nimbus.store_request_id', requestId);
		try {
			let result = await withinMs(pending, timeoutMs);
			// Pressure observed while this call waited should not turn an early
			// transport recovery into another D1 attempt during the same burst.
			// Keep waiting on this call's original I/O, up to the allowed deadline.
			if (
				!result &&
				!bestEffort &&
				timeoutMs < maxTimeoutMs &&
				!request.signal.aborted &&
				d1OverloadDelay() > 0
			) {
				timeoutMs = maxTimeoutMs;
				result = await withinMs(pending, Math.max(0, timeoutMs - (performance.now() - started)));
			}
			span?.setAttribute('http.response.status_code', result?.status ?? 0);
			return result;
		} catch (error) {
			diagnostic(request, 'headers', {
				reason: 'transport_error',
				requestId,
				headerMs: performance.now() - started,
				error: String(error)
			});
			throw error;
		}
	});
	const headerMs = performance.now() - started;
	if (response && !isStoreTransportFailure(response.status)) {
		if (headerMs >= 500)
			console.log(
				JSON.stringify({
					event: 'nimbus.store_headers',
					path: new URL(request.url).pathname,
					requestId,
					status: response.status,
					headerMs,
					timeoutMs,
					edge: response.headers.get('CF-Cache-Status'),
					age: response.headers.get('Age')
				})
			);
		return bestEffort ? response : guardBody(response, request, abort, deadlineAt);
	}
	if (request.signal.aborted) throw request.signal.reason;
	const reason = response ? String(response.status) : 'header_timeout';
	const deadlineExhausted = !bestEffort && recoveryBudgetExhausted(deadlineAt);
	diagnostic(request, 'headers', {
		reason,
		requestId,
		headerMs,
		timeoutMs,
		...(bestEffort
			? { recovery: 'skipped' }
			: deadlineExhausted
				? { recovery: 'deadline_exhausted' }
				: {})
	});
	// Abort is best-effort: a transport that ignores the signal may still
	// produce a response. Dispose that late body without awaiting it or adding
	// a permanently pending waitUntil task to this request.
	abort.abort();
	cancelStoreBody(response);
	if (!response) void pending.then(cancelStoreBody, () => {});
	if (bestEffort) throw new AdmissionError('Best-effort store work deferred after failure', 5);
	if (deadlineExhausted)
		throw new AdmissionError('Cached store recovery budget exhausted; retry shortly', 2);
	state.bypass = true;
	countLoopbackFallback();
	return directWithinDeadline(direct, deadlineAt);
}

/** Metadata stays private until fully consumed, so a broken cached body can
 * safely retry once as a whole. NAR streams must keep using readViaStore:
 * bytes already delivered to a client can never be replaced or spliced. */
export function readStoreMetadata<T>(
	ctx: ExecutionContext | undefined,
	request: Request,
	direct: () => Promise<Response>,
	consume: (response: Response) => Promise<T>,
	stale?: (response: Response) => boolean,
	options?: StoreReadOptions
): Promise<{ response: Response; value: T }> {
	return withStoreRecovery(async () => {
		const result = await readMetadataOnce(ctx, request, direct, consume, options);
		// An expired edge entry must not hand its contents a new lifetime.
		if (!stale?.(result.response)) return result;
		const response = await directWithinDeadline(direct, options?.deadlineAt);
		return {
			response,
			value: await withDeadline(consume(response), options?.deadlineAt, () =>
				cancelStoreBody(response)
			)
		};
	});
}

async function readMetadataOnce<T>(
	ctx: ExecutionContext | undefined,
	request: Request,
	direct: () => Promise<Response>,
	consume: (response: Response) => Promise<T>,
	options?: StoreReadOptions
): Promise<{ response: Response; value: T }> {
	let attemptedDirect = false;
	let refused = false;
	const uncached = () => {
		attemptedDirect = true;
		return directWithinDeadline(direct, options?.deadlineAt);
	};
	try {
		const response = await readViaStore(ctx, request, uncached, options);
		refused = !response.ok;
		return {
			response,
			value: await withDeadline(consume(response), options?.deadlineAt, () =>
				cancelStoreBody(response)
			)
		};
	} catch (error) {
		if (request.signal.aborted || attemptedDirect || refused) throw error;
		if (recoveryBudgetExhausted(options?.deadlineAt)) throw error;
		recovery.getStore()!.bypass = true;
		countLoopbackFallback();
		diagnostic(request, 'metadata', {
			reason: 'transport_error',
			error: error instanceof Error ? error.message : String(error)
		});
		const response = await uncached();
		return {
			response,
			value: await withDeadline(consume(response), options?.deadlineAt, () =>
				cancelStoreBody(response)
			)
		};
	}
}
