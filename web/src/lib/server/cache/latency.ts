import { AsyncLocalStorage } from 'node:async_hooks';
import type { D1Result } from '@cloudflare/workers-types';
import { readSampleRate } from './metrics';

type Stage =
	| 'auth'
	| 'candidates'
	| 'store'
	| 'upstream'
	| 'verdicts'
	| 'preflightRead'
	| 'admission'
	| 'd1'
	| 'r2'
	| 'manifest'
	| 'candidateLoopback'
	| 'candidateVisibility'
	| 'candidateConfirm'
	| 'candidateRefresh'
	| 'proxyKeypair'
	| 'upstreamRedirect'
	| 'wasmWait'
	| 'wasmHold'
	| 'cdcProof'
	| 'cdcLock'
	| 'cdcRead'
	| 'cdcVerify'
	| 'cdcPublish'
	| 'chunkRelease'
	| 'chunkRead';
export const STORE_REQUEST_ID_HEADER = 'X-Nimbus-Store-Request';
export type FillKind = 'candidates' | 'upstreamConfig';
type ReadCounts = { origin: number; coalesced: number };
interface Sample {
	metadataReadsByKind?: Partial<Record<FillKind, ReadCounts>>;
	narinfo?: {
		mode: 'anonymous' | 'authenticated';
		source: 'local' | 'upstream' | 'miss' | 'error';
		path: 'envelope' | 'standalone' | 'memo';
		edge?: string;
		ageSec?: number;
		envelopeAgeSec?: number;
		bodyAgeSec?: number;
	};
	timings: Partial<Record<Stage, number>>;
	d1: number;
	rowsRead: number;
	rowsWritten: number;
	/** Statements D1 reports as served by the primary (Sessions API meta).
	 * Reads issued through readSession should land on a replica; a nonzero
	 * count on a read route is the signal that they did not. */
	d1Primary: number;
	/** Region of the last D1 result, for the served-by breakdown. */
	d1Region: string | null;
	r2: number;
	retries: number;
	loopbackFallbacks: number;
	d1SqlMs: number;
	d1PrimarySqlMs: number;
	d1Attempts: number;
	candidate?: { source: string; listed: boolean };
	metadataReads?: ReadCounts;
	upload?: {
		chunks: number;
		rawBytes: number;
		compressedBytes?: number;
		prefetchedChunks?: number;
	};
}
export function inUpload() {
	return current.getStore()?.upload === true;
}
interface RequestContext {
	upload?: boolean;
	layer: 'gateway' | 'store';
	requestId?: string;
	sample?: Sample;
}
const current = new AsyncLocalStorage<RequestContext>();

// Unsampled refusals also need correlation. Allocate gateway IDs lazily.
export function refusalContext() {
	const ctx = current.getStore();
	if (ctx) return { layer: ctx.layer, requestId: (ctx.requestId ??= crypto.randomUUID()) };
}

export function narinfoMetadata(
	request: Request,
	source: 'local' | 'upstream' | 'miss',
	path: 'envelope' | 'standalone' | 'memo',
	response?: Response,
	envelope?: { envelopeAgeSec?: number; bodyAgeSec?: number }
) {
	const sample = current.getStore()?.sample;
	if (!sample) return;
	sample.narinfo = {
		mode: request.headers.has('Authorization') ? 'authenticated' : 'anonymous',
		source: response?.status === 404 ? 'miss' : response && !response.ok ? 'error' : source,
		path,
		edge: response?.headers.get('CF-Cache-Status') ?? undefined,
		ageSec: response?.headers.has('Age') ? Number(response.headers.get('Age')) : undefined,
		...envelope
	};
}

export async function measure<T>(stage: Stage, op: () => Promise<T>): Promise<T> {
	const state = current.getStore()?.sample;
	if (!state) return op();
	const start = performance.now();
	try {
		return await op();
	} finally {
		state.timings[stage] = (state.timings[stage] ?? 0) + performance.now() - start;
	}
}
/** Stream pumps retain this counter after the header sample has been emitted. */
export function countLoopbackFallback(): void {
	const s = current.getStore()?.sample;
	if (s) {
		s.loopbackFallbacks++;
		s.retries++;
	}
}
export function candidateMetadata(source: string, listed: boolean): void {
	const s = current.getStore()?.sample;
	if (s) s.candidate = { source, listed };
}
export function countMetadataRead(coalesced: boolean, kind?: FillKind): void {
	const s = current.getStore()?.sample;
	if (!s) return;
	s.metadataReads ??= { origin: 0, coalesced: 0 };
	const key = coalesced ? 'coalesced' : 'origin';
	s.metadataReads[key]++;
	if (kind) {
		s.metadataReadsByKind ??= {};
		(s.metadataReadsByKind[kind] ??= { origin: 0, coalesced: 0 })[key]++;
	}
}
export function uploadShape(
	chunks: number,
	rawBytes: number,
	compressedBytes?: number,
	prefetchedChunks?: number
): void {
	const s = current.getStore()?.sample;
	if (s) s.upload = { chunks, rawBytes, compressedBytes, prefetchedChunks };
}

/** A multi-chunk NAR stream's timing: `wait` wraps each chunk get the pump
 * blocks on (R2 or the chunk cache); the rest of the stream is piping, which
 * a slow client stretches through backpressure. */
export interface StreamObserver {
	wait<T>(get: Promise<T>, chunk?: StreamChunk): Promise<T>;
	pipe(
		work: () => Promise<void>,
		bytes: number | null,
		source?: StreamChunk['source']
	): Promise<void>;
	finish(status: 'ok' | 'error', error?: unknown): void;
}
interface StreamChunk {
	index: number;
	key: string;
	source: 'cache' | 'r2';
}

/**
 * A separate completion event: body work outlives observeRequest's header
 * sample. Logged for every stream, sampled or not — multi-chunk NARs are
 * rare and are the tail this event exists to explain. Retry and fallback
 * counts come from the header sample, so only sampled streams carry them.
 * `bytes` and `completedBytes` use stored compressed sizes, not wire byte
 * counters. Status describes the pump: runtime length enforcement and client
 * disconnects can fail a transfer after the pump closed. Start/progress events
 * also survive an invocation killed before its completion log.
 */
export function streamObservation(
	chunks: number,
	bytes: number | null,
	narHash?: string,
	request?: Request
): StreamObserver {
	const sample = current.getStore()?.sample;
	const started = performance.now();
	const retries = sample?.retries ?? 0;
	const fallbacks = sample?.loopbackFallbacks ?? 0;
	let waitMs = 0;
	let maxWaitMs = 0;
	let completedChunks = 0;
	let completedBytes: number | null = 0;
	let phase = 'get';
	let phaseStarted = started;
	let chunk: StreamChunk | undefined;
	let lastProgressMs = 0;
	const emit = (event: string, status?: string, error?: unknown) => {
		const ms = performance.now() - started;
		const log = status === 'error' ? console.error : console.log;
		log(
			JSON.stringify({
				event,
				route: 'GET /_nar/:hash',
				layer: 'store',
				status,
				narHash,
				range: request?.headers.get('Range'),
				requestAborted: request?.signal.aborted,
				abortReason: request?.signal.aborted ? String(request.signal.reason) : undefined,
				chunk,
				error:
					error instanceof Error ? error.message : error === undefined ? undefined : String(error),
				errorType: error instanceof Error ? error.name : undefined,
				errorCause:
					error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined,
				chunks,
				bytes,
				completedChunks,
				completedBytes,
				phase,
				phaseMs: performance.now() - phaseStarted,
				lastProgressMs,
				ms,
				waitMs,
				maxWaitMs,
				pipeMs: ms - waitMs,
				sampled: !!sample,
				retries: sample && sample.retries - retries,
				loopbackFallbacks: sample && sample.loopbackFallbacks - fallbacks
			})
		);
	};
	emit('nimbus.stream.start');
	return {
		async wait(get, currentChunk) {
			phase = 'get';
			const start = performance.now();
			phaseStarted = start;
			chunk = currentChunk;
			try {
				return await get;
			} finally {
				const waited = performance.now() - start;
				waitMs += waited;
				maxWaitMs = Math.max(maxWaitMs, waited);
			}
		},
		async pipe(work, bytes, source) {
			phase = 'pipe';
			phaseStarted = performance.now();
			if (chunk && source) chunk = { ...chunk, source };
			await work();
			completedChunks++;
			completedBytes = completedBytes !== null && bytes !== null ? completedBytes + bytes : null;
			lastProgressMs = performance.now() - started;
			phase = 'close';
			phaseStarted = performance.now();
			if (completedChunks % 16 === 0) emit('nimbus.stream.progress');
		},
		finish(status, error) {
			emit('nimbus.stream', status, error);
		}
	};
}

export function countRetry(): void {
	const s = current.getStore()?.sample;
	if (s) s.retries++;
}
export function countR2(): void {
	const s = current.getStore()?.sample;
	if (s) s.r2++;
}
export function countD1(statements: number, results?: Pick<D1Result, 'meta'>[]): void {
	const s = current.getStore()?.sample;
	if (!s) return;
	s.d1 += statements;
	for (const r of results ?? []) {
		s.rowsRead += r.meta?.rows_read ?? 0;
		s.rowsWritten += r.meta?.rows_written ?? 0;
		const sqlMs = r.meta?.timings?.sql_duration_ms ?? 0;
		s.d1SqlMs += sqlMs;
		s.d1Attempts += r.meta?.total_attempts ?? 1;
		if (r.meta?.served_by_primary) {
			s.d1Primary++;
			s.d1PrimarySqlMs += sqlMs;
		}
		if (r.meta?.served_by_region) s.d1Region = r.meta.served_by_region;
	}
}

const KNOWN_V1_OPS = new Set([
	'upload-path',
	'get-missing-paths',
	'gc',
	'tokens',
	'caches',
	'cache-config',
	'cache-integrity',
	'pin',
	'gc-root',
	'auth-config',
	'cli'
]);
const INTEGRITY_OPS = new Set(['check', 'purge-plan', 'purge-apply', 'purge-replay']);

export function routeTemplate(request: Request, pathname?: string): string {
	const parts = (pathname ?? new URL(request.url).pathname).split('/').filter(Boolean);
	let path: string;
	if (parts[0] === '_upstream_nar') path = '/_upstream_nar/:scope/:file';
	else if (parts[0] === '_upstream_config') path = '/_upstream_config/:version';
	else if (parts[0] === '_anonymous_narinfo_v2') path = '/_anonymous_narinfo_v2/:hash';
	else if (parts[0] === '_visibility') path = '/_visibility/:id';
	else if (parts[0] === '_meta') path = '/_meta/:kind/:hash';
	else if (parts[0] === '_touch') path = '/_touch/:cache/:hash';
	else if (parts[0] === '_manifest') path = '/_manifest/:cache/:hash';
	else if (parts[0] === '_chunk') path = '/_chunk/:key';
	else if (parts[0]?.startsWith('_nar')) path = '/_nar/:hash';
	else if (parts[0] === 'nar') path = '/nar/:file';
	else if (parts[1] === 'nar') path = '/:cache/nar/:file';
	else if (parts[0] === '_proxy_upstream') path = '/_proxy_upstream/:hash.narinfo';
	else if (parts[0] === '_proxy') path = '/_proxy/:cache/:hash.narinfo';
	else if (parts.at(-1)?.endsWith('.narinfo'))
		path = parts.length === 1 ? '/:hash.narinfo' : '/:cache/:hash.narinfo';
	else if (parts[0] === '_api' && parts[1] === 'v1') {
		const operation = KNOWN_V1_OPS.has(parts[2]) ? parts[2] : ':operation';
		path = `/_api/v1/${operation}`;
		if (operation === 'upload-path' && parts[3] === 'chunks')
			path += parts[4] === 'complete' ? '/chunks/complete' : parts[4] ? '/chunks/:hash' : '/chunks';
		else if (operation === 'cache-integrity')
			path += '/:cache' + (parts.length > 4 && INTEGRITY_OPS.has(parts[4]) ? '/' + parts[4] : '');
		else if (parts.length > 3) path += '/:id';
	} else
		path =
			parts.length === 0
				? '/'
				: parts.at(-1) === 'nix-cache-info'
					? '/:cache/nix-cache-info'
					: '/:other';
	return `${request.method} ${path}`;
}

/** Header latency only: body-transfer duration belongs to client/download metrics. */
export async function observeRequest(
	request: Request,
	env: App.Platform['env'],
	layer: 'gateway' | 'store',
	op: () => Promise<Response>,
	route = routeTemplate(request)
): Promise<Response> {
	const path = route.slice(route.indexOf(' ') + 1);
	// Capture every upload, including admission refusals and rare CDC completions.
	const divisor =
		layer === 'gateway' &&
		(path.startsWith('/_api/v1/upload-path') || path === '/_api/v1/get-missing-paths')
			? 1
			: readSampleRate(env);
	const context: RequestContext = {
		upload: layer === 'gateway' && path.startsWith('/_api/v1/upload-path'),
		layer,
		requestId:
			layer === 'store' ? (request.headers.get(STORE_REQUEST_ID_HEADER) ?? undefined) : undefined
	};
	if (Math.random() * divisor >= 1) return current.run(context, op);
	const sample: Sample = {
		timings: {},
		d1: 0,
		rowsRead: 0,
		rowsWritten: 0,
		d1Primary: 0,
		d1Region: null,
		r2: 0,
		retries: 0,
		loopbackFallbacks: 0,
		d1SqlMs: 0,
		d1PrimarySqlMs: 0,
		d1Attempts: 0
	};
	context.sample = sample;
	return current.run(context, async () => {
		const start = performance.now();
		const response = await op();
		const elapsed = performance.now() - start;
		const edge = response.headers.get('CF-Cache-Status') ?? 'NONE';
		const colo = (request as Request & { cf?: { colo?: string } }).cf?.colo ?? 'unknown';
		try {
			env.CACHE_METRICS?.writeDataPoint({
				// Append only: blob7 is the region that served the request's last D1
				// statement ('' when none ran), for the replica-placement view.
				blobs: [
					'latency',
					layer,
					route,
					edge,
					colo,
					String(response.status),
					sample.d1Region ?? ''
				],
				doubles: [
					divisor,
					elapsed,
					sample.d1,
					sample.rowsRead,
					sample.rowsWritten,
					sample.r2,
					sample.retries,
					// -1 marks an unknown size (a streamed body without
					// Content-Length) so it is not averaged in as an empty response.
					response.headers.has('Content-Length')
						? Number(response.headers.get('Content-Length'))
						: -1,
					sample.timings.auth ?? 0,
					sample.timings.candidates ?? 0,
					sample.timings.store ?? 0,
					sample.timings.upstream ?? 0,
					sample.timings.admission ?? 0,
					sample.timings.d1 ?? 0,
					sample.timings.r2 ?? 0,
					sample.d1Primary,
					sample.timings.manifest ?? 0,
					// Append only: double18..20. Additional stage detail lives in logs.
					sample.loopbackFallbacks,
					sample.d1SqlMs,
					sample.d1PrimarySqlMs
				],
				indexes: ['_latency']
			});
			console.log(
				JSON.stringify({
					event: 'nimbus.latency',
					requestId: context.requestId,
					route,
					layer,
					status: response.status,
					edge,
					colo,
					headerMs: elapsed,
					...sample
				})
			);
		} catch {
			/* Observability never changes the response. */
		}
		return response;
	});
}
