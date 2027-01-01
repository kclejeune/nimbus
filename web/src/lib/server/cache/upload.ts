// Upload endpoints:
//
//   PUT  /_api/v1/upload-path                  raw NAR body (or preamble
//                                              variant); server compresses
//   POST /_api/v1/upload-path/chunks           client-side CDC for large
//   PUT  /_api/v1/upload-path/chunks/{hash}    NARs; client cuts + zstds
//   POST /_api/v1/upload-path/chunks/complete
//
// NARs below NAR_CHUNK_THRESHOLD are stored whole (one chunk, compressed in
// one shot). Larger simple uploads are FastCDC-chunked: each content-defined
// chunk dedups against the store or is compressed and stored under its own
// versioned key, and downloads stream the chunks back to back. NARs
// above the Workers request-body limit use the same chunk space: the client
// cuts with a boundary-identical FastCDC, uploads only the chunks the server
// lacks (pre-compressed, stored verbatim), and a stateless complete call
// assembles the NAR from chunk references.

import type { D1Database, D1PreparedStatement, R2ObjectBody } from '@cloudflare/workers-types';
import { errorResponse, jsonResponse as json } from '../attic/http';
import { FastCdcChunker, NAR_CHUNK_THRESHOLD, chunkBuffer } from './chunking';
import {
	compressRawBytes,
	extensionFor,
	initZstd,
	uploadCompressionFor,
	withWasmSlot,
	zstdDecompressWith,
	type CompressionKind
} from './compression';
import { acceptsClientZstd } from './compression/config';
import { countRetry, measure, uploadShape } from './latency';
import { withSpan } from './tracing';
import { prefetchInOrder } from './prefetch';
import { observeUploadChunk, type UploadChunk } from './upload-observation';
import { hedgedReplicaRead } from './read-hedge';
import { findCacheCached } from './cache-lookup';
import * as db from './db';
import { recordPush, recordStoreWrite } from './metrics';
import { issueChunkProof, verifyChunkProof } from './chunk-proof';
import { bytesToHex, stripSha256 } from '../attic/nix-base32';
import {
	MemoryBudget,
	newDigestStream,
	readAll,
	withR2Retry,
	type ExecutionContext
} from './platform';
import { invalidateAfterUpload } from './store';
import { bodyDeadline, bodyWatchdog, isRecord } from '../request-body';
import { uploadConcurrency } from './d1-pressure';
import { AdmissionError, requireStorageBudget } from './admission';
import { CACHE_NAME_RE } from '$lib/utils';

type Env = App.Platform['env'];

/** Bodies at or below this are buffered whole; larger ones stream (also the
 * routing threshold for pull-through ingestion). */
export const MAX_BUFFERED_SIZE = 15 * 1024 * 1024;
/** Single-chunk pre-compressed NARs must decompress strictly below the chunking
 * threshold so the client's zstd frame maps 1:1 to the stored R2 object. */
export const MAX_PRECOMPRESSED_NAR_SIZE = NAR_CHUNK_THRESHOLD - 1;
const MAX_PRECOMPRESSED_BODY_SIZE = NAR_CHUNK_THRESHOLD + 64 * 1024;
const MAX_PREAMBLE_SIZE = 1024 * 1024;
/** Upper bound on a single CDC chunk — matches the chunker's MAX_CHUNK. */
const CDC_MAX_CHUNK = 16 * 1024 * 1024;
const CDC_MAX_COMPRESSED_CHUNK = CDC_MAX_CHUNK + 1024 * 1024;
/**
 * Serving a NAR costs one R2 subrequest per chunk against the invocation's
 * 10,000-subrequest budget (Workers Paid default; raiseable via
 * limits.subrequests); manifests that could never be served are rejected at
 * upload time instead. 2000 chunks ≈ a 16 GB NAR at the ~8 MB chunk target,
 * with 5x subrequest headroom left for the serve's other calls.
 */
const MAX_NAR_CHUNKS = 2000;
/**
 * In-flight processNarChunk tasks per streaming upload. Bounds peak memory:
 * each task can hold a raw chunk (≤16 MiB) plus its compressed output while
 * dedup/PUT round-trips overlap. zstd itself is synchronous and single-
 * threaded, so compression never interleaves.
 */
const STREAM_CONCURRENT_CHUNKS = 2;

// Upload admission covers input buffering through R2 persistence. The budget
// is two full slots — a streamed or unknown-length body holds at most one raw
// chunk (≤16 MiB) plus its compressed form, and two such pipelines fit the
// 128 MiB isolate — while a body of declared length is charged its own
// footprint. The active cap bounds per-isolate D1 write concurrency.
export const UPLOAD_SLOT_BYTES = 32 * 1024 * 1024;
export const uploadMemory = new MemoryBudget(2 * UPLOAD_SLOT_BYTES, 8, uploadConcurrency);
const ADMISSION_WAIT_MS = 5_000;
const STREAMED_ADMISSION_WAIT_MS = 30_000;
const UPLOAD_STREAM_SLACK_BYTES = 1024 * 1024;
const COMPLETION_READ_RETRY_MS = 15_000;

/** Resident bytes of an upload body: raw plus compressed output (≤ raw) plus
 * stream slack for a buffered body of declared length, else a full slot. */
export function uploadWeight(declared: number | null): number {
	if (declared === null || declared > MAX_BUFFERED_SIZE) return UPLOAD_SLOT_BYTES;
	return Math.min(UPLOAD_SLOT_BYTES, 2 * declared + UPLOAD_STREAM_SLACK_BYTES);
}

let prefetchBytes = 0;
let prefetchActive = 0;
let uploadIsolate: string | undefined;
const uploadMemoryState = () => ({
	isolate: (uploadIsolate ??= crypto.randomUUID()),
	...uploadMemory.snapshot(),
	prefetchBytes,
	prefetchActive
});

export type UploadAdmission = (() => void) & {
	shrink(bytes: number): void;
	/** A speculative buffer now belongs to the foreground consumer. */
	consume(): void;
};

async function acquireUpload(
	weight: number,
	waitMs: number,
	kind: 'path' | 'chunk' | 'completion'
): Promise<UploadAdmission> {
	const before = uploadMemoryState();
	const started = performance.now();
	const admitted = await measure('admission', () =>
		uploadMemory.acquireBounded(weight, 64, waitMs)
	);
	const elapsed = performance.now() - started;
	if (!admitted || elapsed >= 1_000) {
		const log = admitted ? console.log : console.warn;
		log(
			JSON.stringify({
				event: 'nimbus.upload_admission',
				kind,
				outcome: admitted ? 'admitted' : 'refused',
				requestedBytes: weight,
				waitLimitMs: waitMs,
				waitMs: elapsed,
				before,
				after: uploadMemoryState()
			})
		);
	}
	if (!admitted) throw new AdmissionError('Upload memory busy; retry shortly', 5);
	return uploadReservation(weight);
}

function uploadReservation(weight: number, prefetched = false): UploadAdmission {
	let held = weight;
	let released = false;
	if (prefetched) {
		prefetchBytes += held;
		prefetchActive++;
	}
	const consume = () => {
		if (!prefetched) return;
		prefetched = false;
		prefetchBytes -= held;
		prefetchActive--;
	};
	const release = () => {
		if (released) return;
		released = true;
		consume();
		uploadMemory.release(held);
	};
	release.shrink = (bytes: number) => {
		if (released) return;
		uploadMemory.shrink(held, bytes);
		if (prefetched) prefetchBytes -= held - bytes;
		held = bytes;
	};
	release.consume = consume;
	return release;
}

/** Below 64 MiB, client-side CDC (zstd) is only allowed for zstd caches so
 * switching a cache to gzip or none after discovery falls back cleanly to the
 * raw upload path instead of publishing zstd bytes. */
const LEGACY_CDC_MIN_SIZE = 64 * 1024 * 1024;

function rejectSmallCdcForNonZstd(narSize: number, compression: string): Response | null {
	return narSize < LEGACY_CDC_MIN_SIZE && !acceptsClientZstd(compression)
		? errorResponse(405, 'Chunked zstd upload below 64 MiB requires a zstd cache')
		: null;
}

/** Admit a NAR-carrying request against the isolate's upload memory, or
 * throw a retryable AdmissionError. Returns the release. A chunk PUT is
 * charged a full slot: its compressed length does not bound its
 * decompressed size. */
export async function admitUpload(
	request: Request,
	route: 'path' | 'chunk'
): Promise<UploadAdmission> {
	const declared = route === 'path' ? declaredLength(request) : null;
	const precompressed = route === 'path' && request.headers.has(NAR_COMPRESSION_HEADER);
	// Pre-compressed uploads copy the compressed buffer into WASM, decompress up
	// to NAR_CHUNK_THRESHOLD in WASM, and may copy raw bytes back for gzip/none
	// caches; charge a full slot like chunk PUTs, then shrink after verification.
	const weight = precompressed ? UPLOAD_SLOT_BYTES : uploadWeight(declared);
	// A path upload without Content-Length is the stock attic client, which
	// streams every NAR and never retries a 503; give it room to queue behind
	// its own fan-out. Everything else keeps the short wait, since a waiter
	// whose client disconnected holds the queue head until its deadline.
	const waitMs =
		route === 'path' && !precompressed && declared === null
			? STREAMED_ADMISSION_WAIT_MS
			: ADMISSION_WAIT_MS;
	return acquireUpload(weight, waitMs, route);
}

/** The request's Content-Length, or null when absent (chunked encoding). */
function declaredLength(request: Request): number | null {
	const raw = request.headers.get('content-length');
	return raw != null && /^\d+$/.test(raw) ? Number(raw) : null;
}

const NAR_INFO_HEADER = 'X-Attic-Nar-Info';
const NAR_INFO_PREAMBLE_HEADER = 'X-Attic-Nar-Info-Preamble-Size';
export const NAR_COMPRESSION_HEADER = 'X-Nimbus-Nar-Compression';
export const UPLOAD_COMPRESSION_ADVERTISE_HEADER = 'X-Nimbus-Upload-Compression';

/** A publishTrust-guarded object insert changed no row: the upstream's key,
 * URL, subscription or the cache's liveness changed between the trust check
 * at ingest start and publication. Nothing was published. */
export class PublicationRejectedError extends Error {
	constructor(info: { cache: string; store_path_hash: string }) {
		super(
			`publication of ${info.store_path_hash} into ${info.cache} rejected: upstream trust changed`
		);
	}
}

export interface UploadNarInfo {
	publishTrust?: db.NewObject['publishTrust'];
	cache: string;
	store_path_hash: string;
	store_path: string;
	references: string[];
	system: string | null;
	deriver: string | null;
	sigs: string[];
	ca: string | null;
	nar_hash: string;
	/** Provenance, stamped server-side (client-supplied values are overwritten
	 * by the router / pullthrough): 'push' or 'pullthrough:<upstream url>'. */
	source?: string | null;
	/** Pushing token's subject, stamped server-side like `source`. */
	created_by?: string | null;
}

const NAR_HASH_RE = /^(sha256:)?[0-9a-f]{64}$/;
const SAFE_LINE_RE = /^[^\r\n\0]*$/;
const SAFE_TOKEN_RE = /^[^\s\0]+$/;

/** Validate every client-controlled value that can reach D1 or a generated
 * narinfo. In particular, line breaks must never enter narinfo fields. */
export function validateUploadNarInfo(value: unknown): Response | null {
	if (!isRecord(value)) return errorResponse(400, 'Invalid NAR info');
	const nullableLine = (v: unknown, max: number) =>
		v === null || (typeof v === 'string' && v.length <= max && SAFE_LINE_RE.test(v));
	const storeBase =
		typeof value.store_path === 'string'
			? value.store_path.slice(value.store_path.lastIndexOf('/') + 1)
			: '';
	if (
		typeof value.cache !== 'string' ||
		!CACHE_NAME_RE.test(value.cache) ||
		typeof value.store_path_hash !== 'string' ||
		!db.STORE_PATH_HASH_RE.test(value.store_path_hash) ||
		typeof value.store_path !== 'string' ||
		value.store_path.length > 4096 ||
		!value.store_path.startsWith('/') ||
		storeBase.length <= value.store_path_hash.length + 1 ||
		!storeBase.startsWith(`${value.store_path_hash}-`) ||
		!SAFE_TOKEN_RE.test(value.store_path) ||
		typeof value.nar_hash !== 'string' ||
		!NAR_HASH_RE.test(value.nar_hash) ||
		!Array.isArray(value.references) ||
		value.references.length > 4096 ||
		!value.references.every(
			(r) => typeof r === 'string' && r.length <= 4096 && SAFE_TOKEN_RE.test(r)
		) ||
		!Array.isArray(value.sigs) ||
		value.sigs.length > 64 ||
		!value.sigs.every((s) => typeof s === 'string' && s.length <= 8192 && SAFE_TOKEN_RE.test(s)) ||
		!nullableLine(value.system, 256) ||
		!nullableLine(value.deriver, 4096) ||
		!nullableLine(value.ca, 4096)
	) {
		return errorResponse(400, 'Invalid NAR info');
	}
	return null;
}

function validateStoreDirectory(info: UploadNarInfo, storeDir: string): Response | null {
	return info.store_path.startsWith(`${storeDir.replace(/\/+$/, '')}/${info.store_path_hash}-`)
		? null
		: errorResponse(400, 'Store path does not belong to the cache store directory');
}

function uploadedResult(fileSize: number | null, fracDeduplicated: number): Response {
	// file_size is omitted (not null) when unknown, like the reference's
	// skip_serializing_if.
	return json({
		kind: fracDeduplicated === 1 ? 'deduplicated' : 'uploaded',
		...(fileSize != null ? { file_size: fileSize } : {}),
		frac_deduplicated: fracDeduplicated
	});
}

/** Every stored representation gets a key that can never be minted again;
 * logical dedup stays by (raw hash, compression) in D1. A key is only ever
 * deleted by chunk_repair retirement or GC, both of which act on a key no
 * row points at any more; a reusable (content-addressed) key would let a
 * concurrent fresh upload land under it between that check and the delete.
 * The pointer moves (repair, stageChunk takeover) journal the displaced key
 * so it is retired rather than leaked. */
function versionedKey(prefix: 'chunk' | 'nar', hex: string, kind: CompressionKind): string {
	return `${prefix}/${hex.slice(0, 2)}/${hex}.${crypto.randomUUID()}${extensionFor(kind)}`;
}

function remoteFileJson(key: string): string {
	return JSON.stringify({ bucket: 'cache', key });
}

function toHex(buf: ArrayBuffer): string {
	return bytesToHex(new Uint8Array(buf));
}

/**
 * Proof of possession (reference-server default): a client whose upload
 * dedups must still stream the NAR so we can verify it actually has the
 * bytes, not just the hash. Returns an error Response on mismatch.
 */
async function verifyPossession(
	body: Uint8Array | ReadableStream<Uint8Array> | null,
	narHash: string
): Promise<Response | null> {
	let actual: string;
	if (body == null) {
		return errorResponse(400, 'Missing NAR body (proof of possession required)');
	} else if (body instanceof Uint8Array) {
		actual = toHex(await crypto.subtle.digest('SHA-256', body as BufferSource));
	} else {
		const hasher = newDigestStream();
		hasher.digest.catch(() => {});
		const reader = body.getReader();
		const watchdog = bodyWatchdog(reader, bodyDeadline());
		const writer = hasher.getWriter();
		try {
			for (;;) {
				const { done, value } = await watchdog.read(() => reader.read());
				if (done) break;
				await writer.write(value as BufferSource);
			}
			await writer.close();
			actual = toHex(await hasher.digest);
		} catch (e) {
			await reader.cancel(e).catch(() => {});
			await writer.abort(e).catch(() => {});
			throw e;
		} finally {
			watchdog.close();
			reader.releaseLock();
			writer.releaseLock();
		}
	}
	if (actual !== stripSha256(narHash)) {
		return errorResponse(400, `NAR hash mismatch: expected ${stripSha256(narHash)}, got ${actual}`);
	}
	return null;
}

/**
 * Whole-NAR dedup hold with a replica probe first — the canonical
 * probe-before-lock rationale, shared by the chunk probe in processNarChunk
 * and pull-through ingestion: the hold is an UPDATE, so taking it directly
 * costs a primary write-txn even when no valid row exists, which is the
 * common case for new content. Only a probe hit takes the (authoritative)
 * lock. A stale replica miss just means redundant fresh-path work that the
 * content-addressed design already converges (here a duplicate nar row,
 * which concurrent pushes of the same NAR could always produce and the
 * orphan reaper tolerates; a row young enough to be missing from a replica
 * is inside the reaper's grace period). A probe hit whose row vanished
 * before the lock (GC race) comes back null and falls through to fresh.
 */
export async function tryLockNarProbed(
	env: Env,
	narHash: string,
	probe = probeNar(env, narHash)
): Promise<db.NarRow | null> {
	return (await probe) ? db.tryLockNar(env.ATTIC_DB, narHash) : null;
}

/** tryLockNarProbed's replica read, startable ahead of the lock. */
export function probeNar(
	env: Env,
	narHash: string,
	ctx?: ExecutionContext
): Promise<db.NarRow | null> {
	return withSpan(ctx, 'upload dedup probe', () =>
		hedgedReplicaRead(env.ATTIC_DB, ctx, (session) => db.findValidNar(session, narHash))
	);
}

/** Hands work to the request's waitUntil (see publishThenRelease). */
export type Defer = (work: Promise<unknown>) => void;

function deferTo(ctx: ExecutionContext | undefined): Defer | undefined {
	return ctx && ((work) => ctx.waitUntil(work));
}

/**
 * Run a publication, then release its holds: awaited when it fails, after the
 * response when it succeeds and the request can outlive it — the response
 * does not depend on the release, so it need not wait a primary round trip.
 * Pull-through already runs in waitUntil and passes no `defer`. The rows just
 * published protect the held ones from the reaper meanwhile, and every
 * release swallows its own failure: a lost one leaves the hold to age out.
 * Build `release` with a module-level factory (releaseNarHold, settleHolds)
 * so a deferred release retains only ids, not its caller's request body.
 */
async function publishThenRelease<T>(
	defer: Defer | undefined,
	publish: () => Promise<T>,
	releaseOnSuccess: () => Promise<void>,
	releaseOnFailure: () => Promise<void> = releaseOnSuccess
): Promise<T> {
	let published: T;
	try {
		published = await publish();
	} catch (e) {
		await releaseOnFailure();
		throw e;
	}
	if (defer) defer(releaseOnSuccess());
	else await releaseOnSuccess();
	return published;
}

// The release stays out of the insert's retried call: a replay after a
// committed-but-lost response would decrement again and could consume a
// concurrent upload's hold.
const releaseNarHold = (env: Env, narId: number) => () =>
	db.releaseNarLock(env.ATTIC_DB, narId).catch(() => {});

/** Create an object row pointing at an existing NAR (dedup hit). Also used
 * by pull-through ingestion (pullthrough.ts). */
export async function finishDeduplicated(
	env: Env,
	info: UploadNarInfo,
	cacheId: number,
	narId: number,
	defer?: Defer
): Promise<Response> {
	await publishThenRelease(
		defer,
		async () => {
			if (!(await db.createObject(env.ATTIC_DB, newObjectFrom(info, cacheId, narId)))) {
				// The NAR is shared with whoever else holds it; only this cache's
				// attachment was refused, so there is nothing to roll back.
				throw new PublicationRejectedError(info);
			}
		},
		releaseNarHold(env, narId)
	);
	return uploadedResult(null, 1);
}

/** The object row an upload lands, shared by every insert site. */
function newObjectFrom(info: UploadNarInfo, cacheId: number, narId: number): db.NewObject {
	return {
		cache_id: cacheId,
		nar_id: narId,
		store_path_hash: info.store_path_hash,
		store_path: info.store_path,
		references: info.references,
		system: info.system,
		deriver: info.deriver,
		sigs: info.sigs,
		ca: info.ca,
		source: info.source ?? 'push',
		created_by: info.created_by ?? null,
		publishTrust: info.publishTrust
	};
}

// --- FastCDC chunked storage (NARs ≥ NAR_CHUNK_THRESHOLD) ---

interface NarChunkRecord {
	/** Every stored chunk has a held D1 row before its R2 PUT. */
	chunkId: number;
	/** holders_count was bumped and must be released after linking. */
	locked: boolean;
	/** Staged by this upload (bytes now in R2) and still pending publish. */
	fresh: boolean;
	/** sha256 hex of the raw (uncompressed) chunk. */
	hash: string;
	size: number;
	fileHash: string | null;
	fileSize: number | null;
	/** R2 key, set for freshly stored chunks. */
	key?: string;
}

/**
 * Stage a held row, then PUT the bytes. The returned row is held by us and
 * still 'P' when we stored it (the caller publishes it, batched with the
 * NAR's other rows) or already 'V' when an identical chunk existed. The
 * storage budget is charged only for bytes actually written, one unit per
 * started MiB, after staging: a dedup hit must not spend it.
 */
async function storeChunk(env: Env, chunk: db.NewChunk, data: Uint8Array): Promise<db.ChunkRow> {
	const row = await db.stageChunk(env.ATTIC_DB, chunk);
	// Only a live pending row from a different encoder refuses; it publishes
	// or dies within seconds, so ask for a short retry.
	if (!row) throw new AdmissionError('Chunk is being stored by another upload', 5);
	if (row.state === 'V') return row;
	try {
		await requireStorageBudget(env.STORAGE_WRITE_LIMITER, data.byteLength);
		const key = db.chunkKey(row);
		if (!key) throw new Error('Staged chunk has no storage key');
		await withR2Retry(() => env.CACHE_BUCKET.put(key, data as unknown as ArrayBuffer));
		return row;
	} catch (e) {
		// Unheld and unpublished: adoptable by a retry, reapable by GC.
		await db.releaseChunkLocksById(env.ATTIC_DB, [row.id]).catch(() => {});
		throw e;
	}
}

/** Dedup one CDC chunk against the store, or compress and upload it. */
async function processNarChunk(
	env: Env,
	kind: CompressionKind,
	raw: Uint8Array
): Promise<NarChunkRecord> {
	let rawBuf: Uint8Array | null = raw;
	const rawLength = rawBuf.length;
	const hash = toHex(await crypto.subtle.digest('SHA-256', rawBuf as BufferSource));

	// Same probe-before-lock as tryLockNarProbed (which owns the rationale);
	// a stale replica miss re-stores content-addressed bytes that the
	// (chunk_hash, compression) unique index converges.
	const probed = await db.findChunk(db.readSession(env.ATTIC_DB), `sha256:${hash}`, kind);
	const existing = probed ? await db.tryLockChunk(env.ATTIC_DB, `sha256:${hash}`, kind) : null;
	if (existing) {
		recordStoreWrite(env, { deduplicated: true, fileBytes: existing.file_size ?? 0 });
		return {
			chunkId: existing.id,
			locked: true,
			fresh: false,
			hash,
			size: rawLength,
			fileHash: existing.file_hash,
			fileSize: existing.file_size
		};
	}

	const data = kind === 'none' ? rawBuf : await withWasmSlot(() => compressRawBytes(rawBuf!, kind));
	// Release the raw chunk reference before hashing/staging/PUT so concurrent
	// chunks in handleStreamingUpload don't retain old raw buffers.
	rawBuf = null;
	const fileHash =
		kind === 'none' ? hash : toHex(await crypto.subtle.digest('SHA-256', data as BufferSource));
	const key = versionedKey('chunk', hash, kind);
	const stored = await storeChunk(
		env,
		{
			state: 'P',
			chunk_hash: `sha256:${hash}`,
			chunk_size: rawLength,
			file_hash: fileHash,
			file_size: data.length,
			compression: kind,
			remote_file: remoteFileJson(key),
			remote_file_id: key
		},
		data
	);
	recordStoreWrite(env, {
		deduplicated: stored.state === 'V',
		fileBytes: stored.file_size ?? 0
	});
	return {
		chunkId: stored.id,
		locked: true,
		fresh: stored.state !== 'V',
		hash,
		size: rawLength,
		fileHash: stored.file_hash,
		fileSize: stored.file_size,
		key
	};
}

/**
 * Publish this upload's fresh chunks, link every chunk, then publish the NAR
 * and its object — one batched primary transaction per NAR rather than a
 * write per chunk on the body-read path. Holds protect every chunk across
 * the earlier chunkref batches and failures; fresh rows sit at 'P' until
 * here, invisible to dedup, so a concurrent identical upload shares the
 * pending row (stageChunk) instead of finding it.
 */
async function linkChunkedNar(
	env: Env,
	info: UploadNarInfo,
	cacheId: number,
	kind: CompressionKind,
	records: NarChunkRecord[],
	narSize: number,
	defer?: Defer
): Promise<void> {
	const d1 = env.ATTIC_DB;
	const fresh = [...new Set(records.filter((r) => r.fresh).map((r) => r.chunkId))];
	const refs = records.map((record, seq) => ({
		seq,
		chunkId: record.chunkId,
		chunkHash: `sha256:${record.hash}`
	}));
	// Staged chunks may be shared with another upload; GC owns their R2
	// cleanup, so only the NAR (inside publishNar) is rolled back on failure.
	await publishThenRelease(
		defer,
		() =>
			publishNar(d1, info, cacheId, narSize, kind, records.length, (ref) => [
				...db.publishChunksStmts(d1, fresh),
				...db.insertChunkRefsStmts(d1, ref, refs, kind)
			]),
		settleHolds(env, chunkSettlements(records, false)),
		settleHolds(env, chunkSettlements(records, true))
	);
}

/**
 * Insert the nar row, run `link` against it, attach the object and mark the
 * NAR valid — all in one D1 batch (one transaction, one primary round trip)
 * addressing the new row by hash. When everything fits in one atomic batch,
 * the nar row inserts directly as 'V' (avoiding a same-txn 'P'->'V' update).
 * A link too large for one batch commits the first window as 'P', reads the
 * id it returned and runs the rest by id, marking 'V' in the final window.
 */
async function publishNar(
	d1: D1Database,
	info: UploadNarInfo,
	cacheId: number,
	narSize: number,
	compression: string,
	numChunks: number,
	link: (ref: db.NarRef) => D1PreparedStatement[]
): Promise<number> {
	const object = newObjectFrom(info, cacheId, 0);
	const byHashLinks = link({ pendingHash: info.nar_hash });
	// Compute nar.file_size inside the final publication transaction from the
	// linked chunk rows so concurrent repairs or damaged chunks never leave a
	// stale denormalized total.
	const singleBatch = 1 + byHashLinks.length + 2 <= db.STMT_BATCH;
	const byHash = singleBatch
		? [
				db.insertNarStmt(d1, {
					state: 'V',
					nar_hash: info.nar_hash,
					nar_size: narSize,
					compression,
					num_chunks: numChunks
				}),
				...byHashLinks,
				db.syncNarFileSizeStmt(d1, { pendingHash: info.nar_hash }),
				db.insertObjectStmt(d1, object, { pendingHash: info.nar_hash })
			]
		: [
				db.insertNarStmt(d1, {
					state: 'P',
					nar_hash: info.nar_hash,
					nar_size: narSize,
					compression,
					num_chunks: numChunks
				}),
				...byHashLinks,
				db.updateNarStateStmt(d1, { pendingHash: info.nar_hash }, 'V'),
				db.insertObjectStmt(d1, object, { pendingHash: info.nar_hash })
			];
	const results = await db.dbBatch(d1, byHash.slice(0, db.STMT_BATCH));
	const narId = db.insertedNarId(results[0]);
	try {
		if (!singleBatch) {
			// The first window held the INSERT plus STMT_BATCH - 1 statements.
			const rest = [
				...link(narId),
				db.updateNarStateStmt(d1, narId, 'V'),
				db.insertObjectStmt(d1, object, narId)
			].slice(db.STMT_BATCH - 1);
			results.push(...(await db.runBatched(d1, rest)));
		}
		const objectResult = results[results.length - 1];
		if (!(await db.objectPublished(d1, { ...object, nar_id: narId }, objectResult)))
			throw new PublicationRejectedError(info);
		return narId;
	} catch (e) {
		await db.updateNarState(d1, narId, 'D').catch(() => {});
		throw e;
	}
}

async function finalizeChunkedNar(
	env: Env,
	info: UploadNarInfo,
	cacheId: number,
	kind: CompressionKind,
	records: NarChunkRecord[],
	narSize: number,
	defer?: Defer
): Promise<Response> {
	await linkChunkedNar(env, info, cacheId, kind, records, narSize, defer);
	const dedupedBytes = records.reduce((sum, r) => sum + (r.key ? 0 : r.size), 0);
	const fileSize = records.every((r) => r.fileSize != null)
		? records.reduce((sum, r) => sum + (r.fileSize ?? 0), 0)
		: null;
	return uploadedResult(fileSize, narSize > 0 ? dedupedBytes / narSize : 0);
}

/** Publish whatever fresh bytes landed and drop every hold, in one batch.
 * One entry per held record, not per row: a chunk repeated within a NAR was
 * held once per occurrence and must be released as many times. */
async function releaseChunkLocks(env: Env, records: NarChunkRecord[]): Promise<void> {
	await settleHolds(env, chunkSettlements(records))();
}

function chunkSettlements(
	records: NarChunkRecord[],
	publishFresh = true
): { id: number; publish: boolean }[] {
	return records
		.filter((r) => r.locked)
		.map((r) => ({ id: r.chunkId, publish: publishFresh && r.fresh }));
}

const settleHolds = (env: Env, held: { id: number; publish: boolean }[]) => () =>
	measure('chunkRelease', () => db.settleChunks(env.ATTIC_DB, held).catch(() => {}));

/** nar + chunk + chunkref + object rows for a freshly stored single-chunk NAR. */
async function createUploadRows(
	env: Env,
	info: UploadNarInfo,
	cacheId: number,
	opts: {
		narSize: number;
		compression: string;
		fileSize: number;
		chunkId: number;
		fresh: boolean;
	}
): Promise<Response> {
	const d1 = env.ATTIC_DB;
	// The staged chunk owns the R2 key; on failure GC handles rollback without
	// a check-then-delete race against another upload adopting these bytes.
	await publishNar(d1, info, cacheId, opts.narSize, opts.compression, 1, (ref) => [
		...(opts.fresh ? [db.publishChunkStmt(d1, opts.chunkId)] : []),
		db.insertChunkRefStmt(d1, ref, 0, opts.chunkId, info.nar_hash, opts.compression)
	]);
	return uploadedResult(opts.fileSize, opts.fresh ? 0 : 1);
}

/**
 * Split the leading `size` bytes off a stream without buffering the rest:
 * returns the head plus a stream of everything after it, or null when the
 * body ends early.
 */
async function splitStream(
	body: ReadableStream<Uint8Array>,
	size: number
): Promise<{ head: Uint8Array; rest: ReadableStream<Uint8Array> } | null> {
	const reader = body.getReader();
	const watchdog = bodyWatchdog(reader, bodyDeadline());
	const head = new Uint8Array(size);
	let got = 0;
	let leftover: Uint8Array | null = null;
	try {
		while (got < size) {
			const { done, value } = await watchdog.read(() => reader.read());
			if (done) {
				watchdog.close();
				reader.releaseLock();
				return null;
			}
			if (!value || value.length === 0) continue;
			const take = Math.min(size - got, value.length);
			head.set(value.subarray(0, take), got);
			got += take;
			if (take < value.length) leftover = value.subarray(take);
		}
	} catch (e) {
		watchdog.close();
		reader.releaseLock();
		throw e;
	}
	const rest = new ReadableStream<Uint8Array>({
		start(controller) {
			if (leftover) controller.enqueue(leftover);
		},
		async pull(controller) {
			try {
				const { done, value } = await watchdog.read(() => reader.read());
				if (done) {
					watchdog.close();
					reader.releaseLock();
					controller.close();
				} else {
					controller.enqueue(value);
				}
			} catch (e) {
				watchdog.close();
				reader.releaseLock();
				throw e;
			}
		},
		cancel(reason) {
			watchdog.close();
			const cancelling = reader.cancel(reason);
			reader.releaseLock();
			return cancelling;
		}
	});
	return { head, rest };
}

/** PUT /_api/v1/upload-path */
export async function handleUploadPath(
	request: Request,
	env: Env,
	ctx: ExecutionContext | undefined,
	canPush: (cacheName: string) => boolean,
	tokenSub: string | null = null,
	admission?: UploadAdmission | null
): Promise<Response> {
	// NAR info comes from a header, or as a JSON preamble before the NAR bytes.
	// Either way the NAR itself stays a stream; nothing is buffered until the
	// size-based branch below decides to.
	let parsedInfo: unknown = null;
	let narBody: ReadableStream<Uint8Array> | null = request.body;
	// Bytes of NAR expected, when the client declared a length; null means
	// unknown (chunked transfer encoding) and forces the streaming path.
	let narLength = declaredLength(request);

	const uploadEncodingRaw = request.headers.get(NAR_COMPRESSION_HEADER);
	const uploadEncoding = uploadEncodingRaw ? uploadEncodingRaw.trim().toLowerCase() : null;
	if (uploadEncoding !== null && uploadEncoding !== 'zstd') {
		return errorResponse(400, `Unsupported upload compression: ${uploadEncoding}`);
	}

	const headerRaw = request.headers.get(NAR_INFO_HEADER);
	if (headerRaw) {
		try {
			parsedInfo = JSON.parse(headerRaw);
		} catch (e) {
			return errorResponse(400, `Invalid NAR info: ${e}`);
		}
	} else {
		if (uploadEncoding !== null) {
			return errorResponse(400, 'Pre-compressed uploads require X-Attic-Nar-Info header');
		}
		const preambleSizeRaw = request.headers.get(NAR_INFO_PREAMBLE_HEADER);
		if (!preambleSizeRaw) return errorResponse(400, 'Missing NAR info');
		const preambleSize = Number(preambleSizeRaw);
		if (!Number.isInteger(preambleSize) || preambleSize <= 0 || preambleSize > MAX_PREAMBLE_SIZE) {
			return errorResponse(400, 'Invalid preamble size');
		}
		if (!request.body) return errorResponse(400, 'Missing request body');
		const split = await splitStream(request.body, preambleSize);
		if (!split) return errorResponse(400, 'Body shorter than preamble');
		try {
			parsedInfo = JSON.parse(new TextDecoder().decode(split.head));
		} catch (e) {
			return errorResponse(400, `Invalid NAR info preamble: ${e}`);
		}
		narBody = split.rest;
		if (narLength != null) narLength = Math.max(0, narLength - preambleSize);
	}
	if (!parsedInfo) return errorResponse(400, 'Missing NAR info');
	const invalidInfo = validateUploadNarInfo(parsedInfo);
	if (invalidInfo) return invalidInfo;
	const info = parsedInfo as unknown as UploadNarInfo;
	if (!canPush(info.cache)) return errorResponse(403, 'Permission denied: push');
	// Provenance is stamped server-side; whatever the client sent is ignored.
	info.publishTrust = undefined;
	info.source = 'push';
	info.created_by = tokenSub;

	// Memoized replica read, like the serve path: push bursts otherwise re-read
	// the row from the primary once per pushed path, and staleness only delays
	// a create-then-push or affects tolerant fields (compression choice).
	// The dedup probe only needs the hash, so it overlaps the cache lookup;
	// the lock still waits for the cache.
	const probe = probeNar(env, info.nar_hash, ctx);
	const [cache] = await Promise.all([findCacheCached(env.ATTIC_DB, info.cache, ctx), probe]);
	if (!cache) return errorResponse(404, `Cache not found: ${info.cache}`);
	const invalidStore = validateStoreDirectory(info, cache.store_dir);
	if (invalidStore) return invalidStore;

	const defer = deferTo(ctx);
	let response: Response;
	let pushedNarBytes = narLength ?? 0;
	// Dedup: an existing valid NAR with this hash just gains another object —
	// after the client proves possession by streaming the claimed bytes.
	const existing = await tryLockNarProbed(env, info.nar_hash, probe);
	if (uploadEncoding === 'zstd') {
		const pre = await handlePrecompressedUpload(
			env,
			info,
			cache.id,
			uploadCompressionFor(cache.compression),
			narBody,
			narLength,
			existing,
			admission,
			defer
		);
		response = pre.response;
		pushedNarBytes = pre.narSize;
	} else if (existing) {
		// Possession verification only streams bytes into a digest. Keep the
		// active-request slot and release the budget for compression buffers.
		admission?.shrink(UPLOAD_STREAM_SLACK_BYTES);
		let denied: Response | null;
		try {
			denied = await verifyPossession(narBody, info.nar_hash);
		} catch (e) {
			await db.releaseNarLock(env.ATTIC_DB, existing.id).catch(() => {});
			throw e;
		}
		if (denied) {
			await db.releaseNarLock(env.ATTIC_DB, existing.id).catch(() => {});
			return denied;
		}
		response = await finishDeduplicated(env, info, cache.id, existing.id, defer);
	} else {
		const kind = uploadCompressionFor(cache.compression);
		if (!narBody) return errorResponse(400, 'Missing request body');

		if (narLength != null && narLength <= MAX_BUFFERED_SIZE) {
			// Capped at the declared length: admission charged for exactly that.
			const body = await readAll(narBody, narLength, narLength);
			if (!body) return errorResponse(400, 'Body exceeds declared Content-Length');
			pushedNarBytes = body.length;
			response = await handleBufferedUpload(env, info, cache.id, kind, body, defer);
		} else {
			response = await handleStreamingUpload(env, narBody, info, cache.id, kind, defer);
		}
	}
	if (response.ok) {
		recordPush(env, info.cache, { deduplicated: !!existing, narBytes: pushedNarBytes });
		ctx?.waitUntil(invalidateAfterUpload(ctx, cache, info.store_path_hash, info.nar_hash));
		scheduleMarkUserPushed(env.ATTIC_DB, ctx, info.created_by);
	}
	return response;
}

/**
 * Handle a client-compressed zstd upload on PUT /_api/v1/upload-path.
 * Decompresses zero-copy inside the single WASM slot to verify both the zstd
 * frame and SHA-256(raw) === info.nar_hash, then stores the client's zstd
 * frame verbatim when the cache uses zstd (zero server-side WASM compression).
 */
async function handlePrecompressedUpload(
	env: Env,
	info: UploadNarInfo,
	cacheId: number,
	kind: CompressionKind,
	narBody: ReadableStream<Uint8Array> | null,
	declared: number | null,
	existing: db.NarRow | null,
	admission: UploadAdmission | null | undefined,
	defer: Defer | undefined
): Promise<{ response: Response; narSize: number }> {
	const rejected = (status: number, message: string) => ({
		response: errorResponse(status, message),
		narSize: 0
	});
	// Every exit before finishDeduplicated takes ownership of the dedup lock
	// must release it, whether by early return or throw.
	let lockHandedOff = false;
	let verified: { narSize: number; rawCopy: Uint8Array | null } | Response;
	let compressed: Uint8Array | null;
	try {
		if (declared != null && declared > MAX_PRECOMPRESSED_BODY_SIZE) {
			await narBody?.cancel().catch(() => {});
			return rejected(413, 'Pre-compressed NAR exceeds single-chunk limit');
		}
		if (!narBody) return rejected(400, 'Missing request body');

		compressed = await readAll(
			narBody,
			declared ?? MAX_PRECOMPRESSED_BODY_SIZE,
			declared ?? undefined
		);
		if (!compressed) {
			return declared != null
				? rejected(400, 'Body exceeds declared Content-Length')
				: rejected(413, 'Pre-compressed NAR exceeds single-chunk limit');
		}
		if (compressed.length === 0) return rejected(400, 'Empty request body');
		if (declared != null && compressed.length !== declared) {
			return rejected(400, 'Body shorter than declared Content-Length');
		}

		const needRawCopy = !existing && kind !== 'zstd';
		verified = await verifyZstdFrame(
			compressed,
			MAX_PRECOMPRESSED_NAR_SIZE,
			stripSha256(info.nar_hash),
			'NAR',
			undefined,
			(raw) => ({ narSize: raw.length, rawCopy: needRawCopy ? raw.slice() : null })
		);
		if (verified instanceof Response) return { response: verified, narSize: 0 };
		lockHandedOff = true;
	} finally {
		if (existing && !lockHandedOff) {
			await db.releaseNarLock(env.ATTIC_DB, existing.id).catch(() => {});
		}
	}

	if (existing) {
		admission?.shrink(UPLOAD_STREAM_SLACK_BYTES);
		const response = await finishDeduplicated(env, info, cacheId, existing.id, defer);
		return { response, narSize: verified.narSize };
	}

	if (kind !== 'zstd') {
		// Cache switched away from zstd after discovery; re-encode from verified raw bytes.
		const response = await handleBufferedUpload(env, info, cacheId, kind, verified.rawCopy!, defer);
		return { response, narSize: verified.narSize };
	}

	admission?.shrink(Math.min(UPLOAD_SLOT_BYTES, compressed.byteLength + UPLOAD_STREAM_SLACK_BYTES));
	const fileHash = toHex(await crypto.subtle.digest('SHA-256', compressed as BufferSource));
	const response = await storeSingleChunkNar(env, info, cacheId, 'zstd', {
		narSize: verified.narSize,
		data: compressed,
		fileHash,
		defer
	});
	return { response, narSize: verified.narSize };
}

/** Isolate-level dedup so a multi-thousand-path push marks user.has_pushed at
 *  most once per isolate instead of once per path. */
const markedPushedUsers = new Set<string>();
const MARKED_PUSHED_MAX = 2_000;

function scheduleMarkUserPushed(
	d1: D1Database,
	ctx: ExecutionContext | undefined,
	userId: string | null | undefined
): void {
	if (!userId || markedPushedUsers.has(userId)) return;
	const work = d1
		.prepare('UPDATE user SET has_pushed = 1 WHERE id = ?1 AND has_pushed = 0')
		.bind(userId)
		.run()
		.then(() => {
			if (markedPushedUsers.size >= MARKED_PUSHED_MAX) markedPushedUsers.clear();
			markedPushedUsers.add(userId);
		})
		.catch(() => {
			// Best-effort onboarding flag; cache-only test DBs omit the admin user table.
		});
	ctx?.waitUntil(work);
}

/** Store one in-memory raw NAR through the native pipeline: FastCDC-chunked
 * when >= NAR_CHUNK_THRESHOLD, single recompressed chunk otherwise; the body
 * is verified against info.nar_hash either way. Also the pull-through
 * ingestion entry point for small NARs (pullthrough.ts). */
export async function handleBufferedUpload(
	env: Env,
	info: UploadNarInfo,
	cacheId: number,
	kind: CompressionKind,
	body: Uint8Array,
	defer?: Defer,
	precompressed?: { data: Uint8Array; fileHash?: string }
): Promise<Response> {
	const narHash = toHex(await crypto.subtle.digest('SHA-256', body as BufferSource));
	if (narHash !== stripSha256(info.nar_hash)) {
		return errorResponse(
			400,
			`NAR hash mismatch: expected ${stripSha256(info.nar_hash)}, got ${narHash}`
		);
	}

	if (body.length >= NAR_CHUNK_THRESHOLD) {
		// Buffered bodies are ≤15 MB (at most a handful of chunks; pull-through
		// routes anything larger through handleStreamingUpload), so all of them
		// process concurrently: dedup checks and R2 puts overlap while the
		// synchronous zstd calls serialize themselves on the single thread.
		const settled = await Promise.allSettled(
			chunkBuffer(body).map((raw) => processNarChunk(env, kind, raw))
		);
		const records = settled
			.filter((s): s is PromiseFulfilledResult<NarChunkRecord> => s.status === 'fulfilled')
			.map((s) => s.value);
		const failed = settled.find((s) => s.status === 'rejected');
		if (failed) {
			await releaseChunkLocks(env, records);
			throw failed.reason;
		}
		return finalizeChunkedNar(env, info, cacheId, kind, records, body.length, defer);
	}

	const data =
		precompressed?.data ??
		(kind === 'none' ? body : await withWasmSlot(() => compressRawBytes(body, kind)));
	const fileHash =
		precompressed?.fileHash ??
		(kind === 'none'
			? narHash
			: toHex(await crypto.subtle.digest('SHA-256', data as BufferSource)));

	return storeSingleChunkNar(env, info, cacheId, kind, {
		narSize: body.length,
		data,
		fileHash,
		defer
	});
}

async function storeSingleChunkNar(
	env: Env,
	info: UploadNarInfo,
	cacheId: number,
	kind: CompressionKind,
	opts: { narSize: number; data: Uint8Array; fileHash: string; defer?: Defer }
): Promise<Response> {
	const storageKey = versionedKey('nar', stripSha256(info.nar_hash), kind);
	const stored = await storeChunk(
		env,
		{
			state: 'P',
			chunk_hash: info.nar_hash,
			chunk_size: opts.narSize,
			file_hash: opts.fileHash,
			file_size: opts.data.length,
			compression: kind,
			remote_file: remoteFileJson(storageKey),
			remote_file_id: storageKey
		},
		opts.data
	);
	const fresh = stored.state !== 'V';
	recordStoreWrite(env, {
		deduplicated: !fresh,
		fileBytes: stored.file_size ?? opts.data.length
	});

	return publishThenRelease(
		opts.defer,
		() =>
			createUploadRows(env, info, cacheId, {
				narSize: opts.narSize,
				compression: kind,
				fileSize: stored.file_size ?? opts.data.length,
				chunkId: stored.id,
				fresh
			}),
		settleHolds(env, [{ id: stored.id, publish: false }]),
		settleHolds(env, [{ id: stored.id, publish: fresh }])
	);
}

/**
 * Streaming upload (>15 MB), also used by pull-through ingestion for large
 * NARs (bounded chunk admission keeps memory flat): FastCDC the incoming
 * NAR, deduplicating each chunk against the store and compressing+storing
 * the fresh ones. The NAR
 * hash is verified before publishing the NAR. Provisional chunk rows make
 * bytes stored before a mismatch or interruption discoverable by GC.
 */
export async function handleStreamingUpload(
	env: Env,
	body: ReadableStream<Uint8Array>,
	info: UploadNarInfo,
	cacheId: number,
	kind: CompressionKind,
	defer?: Defer
): Promise<Response> {
	const narHasher = newDigestStream();
	narHasher.digest.catch(() => {});
	const narWriter = narHasher.getWriter();
	const chunker = new FastCdcChunker();
	// Chunks process concurrently with reading the body, bounded so peak
	// isolate memory stays within uploadMemory: 1 chunk always rides this
	// upload's own 32 MiB slot, and a 2nd concurrent chunk only overlaps when
	// spare isolate budget fits it (so two simultaneous streaming uploads stay
	// well under Cloudflare's 128 MiB isolate limit).
	const pending: Promise<NarChunkRecord>[] = [];
	let admitted = 0;
	const admit = async (raw: Uint8Array) => {
		if (pending.length >= MAX_NAR_CHUNKS) throw new Error('NAR exceeds chunk limit');
		const extraWeight = raw.byteLength;
		let extraHeld = false;
		if (pending.length - admitted >= STREAM_CONCURRENT_CHUNKS) {
			await pending[admitted++];
		}
		if (pending.length - admitted >= 1) {
			extraHeld = uploadMemory.tryAcquire(extraWeight);
			if (!extraHeld) await pending[admitted++];
		}
		const task = processNarChunk(env, kind, raw).finally(() => {
			if (extraHeld) uploadMemory.release(extraWeight);
		});
		task.catch(() => {});
		pending.push(task);
	};
	let narSize = 0;

	// Settled promises re-await instantly, so collecting twice is harmless;
	// the flag ensures holds are only released once.
	const collectRecords = async (): Promise<{
		records: NarChunkRecord[];
		failure: unknown | null;
	}> => {
		const settled = await Promise.allSettled(pending);
		return {
			records: settled
				.filter((s): s is PromiseFulfilledResult<NarChunkRecord> => s.status === 'fulfilled')
				.map((s) => s.value),
			failure: settled.find((s) => s.status === 'rejected')?.reason ?? null
		};
	};
	let released = false;
	const releaseAll = async () => {
		if (released) return;
		released = true;
		await releaseChunkLocks(env, (await collectRecords()).records);
	};

	const reader = body.getReader();
	const watchdog = bodyWatchdog(reader, bodyDeadline());
	try {
		for (;;) {
			const { done, value } = await watchdog.read(() => reader.read());
			if (done) break;
			if (!value || value.length === 0) continue;
			narSize += value.length;
			await narWriter.write(value as unknown as BufferSource);
			for (const raw of chunker.push(value)) {
				await admit(raw);
			}
		}
		const rest = chunker.finish();
		if (rest) await admit(rest);

		await narWriter.close();
		const narHash = toHex(await narHasher.digest);

		const { records, failure } = await collectRecords();
		if (failure) throw failure;

		if (narHash !== stripSha256(info.nar_hash)) {
			await releaseAll();
			return errorResponse(
				400,
				`NAR hash mismatch: expected ${stripSha256(info.nar_hash)}, got ${narHash}`
			);
		}
		if (records.length === 0) {
			return errorResponse(400, 'Empty NAR');
		}
		// From here linkChunkedNar owns the holds.
		released = true;
		return finalizeChunkedNar(env, info, cacheId, kind, records, narSize, defer);
	} catch (e) {
		await reader.cancel(e).catch(() => {});
		await narWriter.abort(e).catch(() => {});
		await releaseAll();
		throw e;
	} finally {
		watchdog.close();
		reader.releaseLock();
		narWriter.releaseLock();
	}
}

// --- Client-side CDC protocol (large NARs) ---

export interface CdcManifest {
	nar_info: UploadNarInfo;
	nar_size: number;
	/** Raw sha256 hex + uncompressed size per chunk, in NAR order. */
	chunks: { hash: string; size: number; proof?: string }[];
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Shared manifest validation; returns an error Response or null. */
export function validateManifest(body: CdcManifest): Response | null {
	if (!isRecord(body) || !Number.isSafeInteger(body.nar_size) || body.nar_size <= 0) {
		return errorResponse(400, 'Invalid manifest');
	}
	if (validateUploadNarInfo(body.nar_info)) return errorResponse(400, 'Invalid manifest');
	if (!Array.isArray(body.chunks) || body.chunks.length === 0) {
		return errorResponse(400, 'Manifest has no chunks');
	}
	if (body.chunks.length > MAX_NAR_CHUNKS) {
		return errorResponse(
			400,
			`Manifest has ${body.chunks.length} chunks; NARs above ${MAX_NAR_CHUNKS} chunks cannot be served`
		);
	}
	let total = 0;
	for (const chunk of body.chunks) {
		if (!isRecord(chunk) || typeof chunk.hash !== 'string' || !HEX64.test(chunk.hash))
			return errorResponse(400, `Invalid chunk hash`);
		if (!Number.isInteger(chunk.size) || chunk.size <= 0 || chunk.size > CDC_MAX_CHUNK) {
			return errorResponse(400, `Invalid chunk size: ${chunk.size}`);
		}
		total += chunk.size;
	}
	if (total !== body.nar_size) {
		return errorResponse(400, `Chunk sizes sum to ${total}, expected nar_size ${body.nar_size}`);
	}
	return null;
}

/**
 * POST /_api/v1/upload-path/chunks — which chunks of this NAR the server
 * lacks. Already-attached NARs are read-only no-ops; new attachments are
 * created exclusively by complete. Chunk existence is checked against zstd.
 *
 * A stored chunk is reported present, with a receipt for the destination,
 * only when the pusher is already entitled to its bytes: a cache holding it
 * is public, is the destination itself, or is one the token may pull from.
 * Push-only access to a private source is not read access, so a chunk known
 * only from such a cache still has to be sent (and verified) — that is the
 * cross-cache disclosure the receipts exist to prevent.
 */
export async function handleCdcQuery(
	env: Env,
	ctx: ExecutionContext | undefined,
	body: CdcManifest,
	canPull: (cacheName: string) => boolean = () => false
): Promise<Response> {
	const denied = validateManifest(body);
	if (denied) return denied;
	const info = body.nar_info;
	const cache = await findCacheCached(env.ATTIC_DB, info.cache, ctx);
	if (!cache) return errorResponse(404, `Cache not found: ${info.cache}`);
	const invalidStore = validateStoreDirectory(info, cache.store_dir);
	if (invalidStore) return invalidStore;
	const smallCdc = rejectSmallCdcForNonZstd(body.nar_size, cache.compression);
	if (smallCdc) return smallCdc;

	if (
		await db.hasAttachedNar(
			db.readSession(env.ATTIC_DB),
			cache.id,
			info.store_path_hash,
			info.nar_hash
		)
	) {
		scheduleMarkUserPushed(env.ATTIC_DB, ctx, info.created_by);
		return uploadedResult(null, 1);
	}

	// Chunks without a valid receipt need either bytes or an entitlement.
	// Replica read: a stale miss only costs the client one chunk upload.
	const unproven = new Map<string, number>();
	const proofs: Record<string, string> = {};
	const verified = await Promise.all(body.chunks.map((c) => verifyChunkProof(env, cache, c)));
	body.chunks.forEach((chunk, i) => {
		if (verified[i]) proofs[chunk.hash] = chunk.proof!;
		else unproven.set(chunk.hash, chunk.size);
	});
	const holders = await db.cachesHoldingChunks(
		db.readSession(env.ATTIC_DB),
		[...unproven.keys()].map((h) => `sha256:${h}`),
		'zstd'
	);
	const missing: string[] = [];
	await Promise.all(
		[...unproven].map(async ([hash, size]) => {
			const entitled = (holders.get(`sha256:${hash}`) ?? []).some(
				(holder) => holder.is_public === 1 || holder.name === cache.name || canPull(holder.name)
			);
			if (entitled) proofs[hash] = await issueChunkProof(env, cache, hash, size);
			else missing.push(hash);
		})
	);
	return json({ kind: 'pending', missing_chunk_hashes: missing, proofs });
}

/**
 * The caller reserves upload memory before buffering. Only decompression
 * and hashing hold a WASM slot; slow body transfers cannot block completion
 * or another admitted chunk's verification. Just the raw length escapes.
 */
async function verifyChunk(
	request: Request,
	hash: string,
	ctx?: ExecutionContext
): Promise<{ compressed: Uint8Array; rawLength: number } | Response> {
	if (Number(request.headers.get('content-length')) > CDC_MAX_COMPRESSED_CHUNK) {
		await request.body?.cancel().catch(() => {});
		return errorResponse(413, 'Compressed chunk too large');
	}
	if (!request.body) return errorResponse(400, 'Empty chunk body');
	const compressed = await withSpan(ctx, 'upload chunk read', () =>
		measure('chunkRead', () =>
			readAll(request.body!, CDC_MAX_COMPRESSED_CHUNK, declaredLength(request) ?? undefined)
		)
	);
	if (!compressed) return errorResponse(413, 'Compressed chunk too large');
	if (compressed.length === 0) return errorResponse(400, 'Empty chunk body');
	return verifyZstdFrame(compressed, CDC_MAX_CHUNK, hash, 'chunk', ctx, (raw) => ({
		compressed,
		rawLength: raw.length
	}));
}

/** Decompress a client zstd frame zero-copy inside the single WASM slot and
 * check SHA-256(raw) against expectedHash. onMatch sees the raw bytes while
 * the slot is held; a hash mismatch or bad frame becomes a 400. */
async function verifyZstdFrame<T>(
	compressed: Uint8Array,
	maxRawSize: number,
	expectedHash: string,
	kind: 'chunk' | 'NAR',
	ctx: ExecutionContext | undefined,
	onMatch: (raw: Uint8Array) => T
): Promise<T | Response> {
	const label = kind === 'chunk' ? 'Chunk' : 'NAR';
	await initZstd();
	return withWasmSlot(() =>
		withSpan(ctx, `upload ${kind.toLowerCase()} verify`, async () => {
			try {
				return await zstdDecompressWith(compressed, maxRawSize, async (raw) => {
					const actual = toHex(await crypto.subtle.digest('SHA-256', raw as BufferSource));
					if (actual !== expectedHash) {
						return errorResponse(
							400,
							`${label} hash mismatch: expected ${expectedHash}, got ${actual}`
						);
					}
					return onMatch(raw);
				});
			} catch (e) {
				return errorResponse(400, `Invalid zstd ${kind}: ${e}`);
			}
		})
	);
}

/**
 * PUT /_api/v1/upload-path/chunks/{hash} — one zstd-compressed chunk, stored
 * verbatim under its content address. Stateless: the chunk row lands
 * immediately (state V); an abandoned push leaves unreferenced rows that the
 * orphan pass reaps after its grace period.
 */
export async function handleCdcChunkPut(
	request: Request,
	env: Env,
	hash: string,
	cacheName: string,
	ctx?: ExecutionContext,
	admission?: UploadAdmission | null
): Promise<Response> {
	if (!HEX64.test(hash)) return errorResponse(400, `Invalid chunk hash: ${hash}`);
	const cache = await findCacheCached(env.ATTIC_DB, cacheName, ctx);
	if (!cache) return errorResponse(400, 'Missing or invalid cache');
	// The dedup lookup depends only on the hash, so its round trip hides
	// behind the body read, decompression and digest. A replica read: a stale
	// miss just stages afresh and the unique index converges it, and the
	// repair path re-reads the primary before acting on a lost compare-and-set.
	// Verification is awaited first regardless: it holds a wasm slot that must
	// be released before this request's admission is, even when the lookup
	// failed.
	const lookup = db.findChunk(db.readSession(env.ATTIC_DB), `sha256:${hash}`, 'zstd');
	lookup.catch(() => {});
	const verified = await verifyChunk(request, hash, ctx);
	if (verified instanceof Response) return verified;
	// Verification dropped its raw buffer. Retain only compressed bytes and
	// stream slack while D1/R2 persist them, keeping the active-request cap.
	admission?.shrink(
		Math.min(UPLOAD_SLOT_BYTES, verified.compressed.byteLength + UPLOAD_STREAM_SLACK_BYTES)
	);
	const existing = await lookup;
	const { compressed, rawLength } = verified;
	const [proof, compressedDigest] = await Promise.all([
		issueChunkProof(env, cache, hash, rawLength),
		existing ? null : crypto.subtle.digest('SHA-256', compressed as BufferSource)
	]);

	// Possession is verified before storage dedup; a hash is not a capability.
	// A valid row whose object is gone, or which completion marked damaged
	// (file metadata cleared) after finding bytes that contradict it, is
	// repaired: the verified bytes go under a new versioned key and the row is
	// moved to it with a compare-and-set on the key it currently names, so
	// concurrent repairs across isolates elect exactly one winner and nothing
	// ever overwrites an object a reader may be streaming. Without a repair
	// path a 409 from completion would loop forever.
	if (existing) {
		const key = db.chunkKey(existing);
		const present =
			key && existing.file_hash !== null
				? await withR2Retry(() => env.CACHE_BUCKET.head(key))
				: null;
		if (present) {
			recordStoreWrite(env, { deduplicated: true, fileBytes: existing.file_size ?? 0 });
			return json({ ok: true, deduplicated: true, proof });
		}
		const repaired = await repairChunk(env, ctx, existing, hash, compressed, proof);
		if (repaired) return repaired;
		// The row vanished under the repair (GC claimed it): store afresh.
	}

	const key = versionedKey('chunk', hash, 'zstd');
	const fileHash = toHex(
		compressedDigest ?? (await crypto.subtle.digest('SHA-256', compressed as BufferSource))
	);
	const stored = await storeChunk(
		env,
		{
			state: 'P',
			chunk_hash: `sha256:${hash}`,
			chunk_size: rawLength,
			file_hash: fileHash,
			file_size: compressed.length,
			compression: 'zstd',
			remote_file: remoteFileJson(key),
			remote_file_id: key
		},
		compressed
	);
	// Awaited, unlike the NAR-level releases: this also publishes the chunk,
	// and the client's cdc-complete, sent on this answer, must find it valid.
	await db.settleChunks(env.ATTIC_DB, [{ id: stored.id, publish: true }]);
	recordStoreWrite(env, { deduplicated: stored.state === 'V', fileBytes: stored.file_size ?? 0 });
	return json({ ok: true, deduplicated: stored.state === 'V', proof });
}

/** Returns null when no valid row remains to repair (GC claimed it between
 * the caller's lookup and the compare-and-set); the caller stores afresh. */
async function repairChunk(
	env: Env,
	ctx: ExecutionContext | undefined,
	existing: db.ChunkRow,
	hash: string,
	compressed: Uint8Array,
	proof: string
): Promise<Response | null> {
	await requireStorageBudget(env.STORAGE_WRITE_LIMITER, compressed.byteLength);
	const key = versionedKey('chunk', hash, 'zstd');
	await withR2Retry(() => env.CACHE_BUCKET.put(key, compressed as unknown as ArrayBuffer));
	const won = await db.repairChunkFile(env.ATTIC_DB, existing.id, existing.remote_file, {
		remote_file: remoteFileJson(key),
		remote_file_id: key,
		file_hash: toHex(await crypto.subtle.digest('SHA-256', compressed as BufferSource)),
		file_size: compressed.length
	});
	if (!won) {
		// A missing/deleted row is not a successful deduplication. Never remove
		// our object until a primary read confirms it is not the live pointer.
		const current = await db.findChunk(env.ATTIC_DB, `sha256:${hash}`, 'zstd');
		if (current && db.chunkKey(current) === key) {
			throw new Error('Repair pointer has no retirement journal');
		}
		await withR2Retry(() => env.CACHE_BUCKET.delete(key));
		if (!current) return null;
		const currentKey = db.chunkKey(current);
		if (
			current.file_hash === null ||
			!currentKey ||
			!(await withR2Retry(() => env.CACHE_BUCKET.head(currentKey)))
		) {
			// The winner's row is itself damaged or its object is gone already:
			// the row moved, so a second compare-and-set against it is a fresh
			// election, not a retry of the one we lost.
			if (current.remote_file === existing.remote_file)
				throw new Error('Chunk repair did not converge');
			return repairChunk(env, ctx, current, hash, compressed, proof);
		}
		recordStoreWrite(env, { deduplicated: true, fileBytes: current.file_size ?? 0 });
		return json({ ok: true, deduplicated: true, proof });
	}
	recordStoreWrite(env, { deduplicated: false, fileBytes: compressed.length });
	const store = ctx?.exports?.CachedStore;
	if (ctx && store) {
		const invalidate = store
			.processChunkRepair(key)
			.catch((error) => console.warn('chunk repair invalidation pending', { key, error }));
		ctx.waitUntil(invalidate);
	}

	return json({ ok: true, deduplicated: false, repaired: true, proof });
}

async function raceR2Get(
	fetchObj: () => Promise<R2ObjectBody | null>,
	signal: AbortSignal,
	ctx: ExecutionContext | undefined
): Promise<R2ObjectBody | null> {
	const pending = fetchObj();
	let stopWaiting!: () => void;
	const stopped = new Promise<undefined>((resolve) => {
		stopWaiting = () => resolve(undefined);
		signal.addEventListener('abort', stopWaiting, { once: true });
		if (signal.aborted) stopWaiting();
	});
	const result = await Promise.race([pending, stopped]).finally(() =>
		signal.removeEventListener('abort', stopWaiting)
	);
	if (result === undefined) {
		const cleanup = pending.then((late) => late?.body.cancel()).catch(() => {});
		deferTo(ctx)?.(cleanup);
		throw signal.reason;
	}
	return result;
}

async function readCompletionChunk(
	object: R2ObjectBody,
	refetch: () => Promise<R2ObjectBody | null>,
	chunk: UploadChunk,
	ctx: ExecutionContext | undefined,
	signal: AbortSignal
): Promise<Uint8Array | null> {
	const read = (source: R2ObjectBody, readSignal: AbortSignal) =>
		observeUploadChunk(
			'body',
			{ ...chunk, expectedBytes: source.size },
			uploadMemoryState,
			(onProgress) =>
				withSpan(ctx, 'complete chunk read', () =>
					measure('cdcRead', async () => {
						if (source.size <= 0 || source.size > CDC_MAX_COMPRESSED_CHUNK) return null;
						const compressed = await readAll(
							source.body as unknown as ReadableStream<Uint8Array>,
							source.size,
							source.size,
							{ signal: readSignal, batch: true, onProgress }
						);
						if (compressed && compressed.byteLength < source.size) {
							throw new Error('R2 chunk body ended before its reported size');
						}
						return compressed;
					})
				),
			readSignal
		);
	const firstSignal = AbortSignal.any([signal, AbortSignal.timeout(COMPLETION_READ_RETRY_MS)]);
	try {
		return await read(object, firstSignal);
	} catch {
		signal.throwIfAborted();
		void object.body.cancel().catch(() => {});
	}

	// Give the same versioned object one fresh read before making the client
	// replay all of completion. Bound both the fetch and the second body read.
	countRetry();
	const retrySignal = AbortSignal.any([signal, AbortSignal.timeout(COMPLETION_READ_RETRY_MS)]);
	const retry = await raceR2Get(refetch, retrySignal, ctx);
	if (!retry) throw new Error('R2 chunk missing on retry');
	try {
		retrySignal.throwIfAborted();
		// The reservation is based on the first object's size.
		if (retry.size !== object.size) throw new Error('R2 chunk size changed on retry');
		return await read(retry, retrySignal);
	} finally {
		void retry.body.cancel().catch(() => {});
	}
}

/**
 * POST /_api/v1/upload-path/chunks/complete — assemble the NAR from chunk
 * references. Locks every chunk; if any vanished (e.g. GC raced), responds
 * 409 with the missing hashes so the client re-uploads those and retries.
 * Cache-bound receipts establish possession; the assembled stream is hashed
 * before any valid NAR or object is published.
 */
export async function handleCdcComplete(
	env: Env,
	ctx: ExecutionContext | undefined,
	body: CdcManifest,
	requestSignal?: AbortSignal
): Promise<Response> {
	const denied = validateManifest(body);
	if (denied) return denied;
	uploadShape(body.chunks.length, body.nar_size);
	const info = body.nar_info;
	const cache = await findCacheCached(env.ATTIC_DB, info.cache, ctx);
	if (!cache) return errorResponse(404, `Cache not found: ${info.cache}`);
	const invalidStore = validateStoreDirectory(info, cache.store_dir);
	if (invalidStore) return invalidStore;
	const smallCdc = rejectSmallCdcForNonZstd(body.nar_size, cache.compression);
	if (smallCdc) return smallCdc;
	const invalidate = () =>
		ctx?.waitUntil(invalidateAfterUpload(ctx, cache, info.store_path_hash, info.nar_hash));
	if (
		await db.hasAttachedNar(
			db.readSession(env.ATTIC_DB),
			cache.id,
			info.store_path_hash,
			info.nar_hash
		)
	) {
		scheduleMarkUserPushed(env.ATTIC_DB, ctx, info.created_by);
		return uploadedResult(null, 1);
	}

	const uniqueProofs = new Map<string, CdcManifest['chunks'][number]>();
	for (const c of body.chunks) {
		const k = `${c.hash}:${c.size}:${c.proof ?? ''}`;
		if (!uniqueProofs.has(k)) uniqueProofs.set(k, c);
	}
	const proven = await measure('cdcProof', () =>
		Promise.all([...uniqueProofs.values()].map((c) => verifyChunkProof(env, cache, c)))
	);
	if (proven.includes(false)) {
		return errorResponse(
			403,
			body.chunks.some((c) => !c.proof)
				? 'Chunk possession proof required; upgrade the nimbus CLI to v0.6.1 or later and retry the push'
				: 'Invalid or expired chunk possession proof; retry the push to obtain fresh proofs'
		);
	}

	// Lock chunks in one batch round-trip (deduplicating repeats within the
	// NAR: one lock per unique row). No replica probe here, unlike
	// tryLockNarProbed: the client only uploaded the chunks reported missing,
	// so a lock hit is the common case and the probe would be pure overhead.
	const uniqueHashes = [...new Set(body.chunks.map((c) => c.hash))];
	const lockedRows = await measure('cdcLock', () =>
		db.tryLockChunks(
			env.ATTIC_DB,
			uniqueHashes.map((h) => `sha256:${h}`),
			'zstd'
		)
	);
	if (
		body.chunks.some((c) => {
			const row = lockedRows.get(`sha256:${c.hash}`);
			return row && row.chunk_size !== c.size;
		})
	) {
		await db.releaseChunkLocksById(
			env.ATTIC_DB,
			[...lockedRows.values()].map((r) => r.id)
		);
		return errorResponse(400, 'Manifest chunk size differs from stored bytes');
	}
	const lockedByHash = new Map<string, NarChunkRecord>();
	const records: NarChunkRecord[] = [];
	const missing: string[] = [];
	for (const chunk of body.chunks) {
		let record = lockedByHash.get(chunk.hash);
		if (!record) {
			const row = lockedRows.get(`sha256:${chunk.hash}`);
			if (!row) {
				if (!missing.includes(chunk.hash)) missing.push(chunk.hash);
				continue;
			}
			record = {
				chunkId: row.id,
				locked: true,
				fresh: false,
				hash: chunk.hash,
				size: chunk.size,
				fileHash: row.file_hash,
				fileSize: row.file_size
			};
			lockedByHash.set(chunk.hash, record);
		}
		records.push(record);
	}
	if (missing.length > 0) {
		await releaseChunkLocks(env, [...lockedByHash.values()]);
		return json({ missing_chunk_hashes: missing }, 409);
	}

	// A SHA-256 of the ordered bytes cannot be inferred from chunk hashes.
	// Read and verify in order under the shared upload memory budget, with
	// one optional body buffered ahead when its reservation fits.
	// Only verification holds a WASM slot; network
	// reads cannot monopolize it. Buffered bytes stay bounded regardless of NAR size.
	// Storage outcomes map to the client's recovery paths: a chunk that
	// vanished (GC raced the upload, or the row outlived its object) or whose
	// stored bytes fail verification is a 409 naming the hash — the row is
	// marked damaged (compare-and-set on the object it names, so a repair
	// that already replaced the object is left alone) and the chunk PUT's
	// repair path re-stores it; a storage error (get, body transfer) is a 503
	// so the client retries the complete call rather than re-uploading.
	const digest = newDigestStream();
	digest.digest.catch(() => {});
	const writer = digest.getWriter();
	const vanished: string[] = [];
	let verified = false;
	let compressedBytes = 0;
	let prefetchedChunks = 0;
	let consuming = false;
	const readAhead = new AbortController();
	const signal = requestSignal
		? AbortSignal.any([requestSignal, readAhead.signal])
		: readAhead.signal;
	let nextChunk = 0;
	try {
		const loads = prefetchInOrder(
			body.chunks,
			4,
			async (chunk) => {
				const details: UploadChunk = {
					narHash: info.nar_hash,
					index: nextChunk++,
					chunkHash: chunk.hash,
					rawBytes: chunk.size
				};
				const row = lockedRows.get(`sha256:${chunk.hash}`)!;
				const key = db.chunkKey(row);
				const get = () =>
					key
						? observeUploadChunk('get', details, uploadMemoryState, () =>
								withSpan(ctx, 'complete chunk get', () =>
									withR2Retry(() => env.CACHE_BUCKET.get(key))
								)
							)
						: Promise.resolve(null);
				try {
					signal.throwIfAborted();
					const getSignal = AbortSignal.any([
						signal,
						AbortSignal.timeout(COMPLETION_READ_RETRY_MS)
					]);
					const object = await raceR2Get(get, getSignal, ctx);
					// Each buffered completion chunk retains only its compressed
					// bytes plus stream slack in JS; decompression uses a zero-copy
					// view into the WASM heap gated by the single WASM slot.
					const fileBytes = Math.min(object?.size ?? 0, CDC_MAX_COMPRESSED_CHUNK);
					const weight = fileBytes + UPLOAD_STREAM_SLACK_BYTES;
					// Read ahead only while the consumer already owns its reservation
					// and isolate-wide speculative buffers stay within UPLOAD_SLOT_BYTES,
					// guaranteeing at least UPLOAD_SLOT_BYTES remains free for in-order
					// chunks across concurrent completions (preventing circular wait).
					let release: UploadAdmission | undefined;
					let compressed: Uint8Array | null | undefined;
					if (
						object &&
						consuming &&
						!signal.aborted &&
						prefetchBytes + weight <= UPLOAD_SLOT_BYTES &&
						uploadMemory.tryAcquire(weight)
					) {
						release = uploadReservation(weight, true);
						try {
							compressed = await readCompletionChunk(
								object,
								get,
								{ ...details, prefetched: true },
								ctx,
								signal
							);
						} catch (error) {
							release();
							throw error;
						}
					}
					return { chunk, details, row, object, compressed, release, weight, get };
				} catch {
					throw new AdmissionError('Chunk storage temporarily unavailable', 5);
				}
			},
			async ({ object, release }) => {
				release?.();
				void object?.body.cancel().catch(() => {});
			},
			deferTo(ctx),
			() => readAhead.abort(new Error('verification stopped'))
		);
		for await (const loaded of loads) {
			const { chunk, row, object } = loaded;
			if (!object) {
				vanished.push(chunk.hash);
				break;
			}
			// Reserve before consuming the body. Admission is per chunk, so a
			// large completion cannot reserve all memory while waiting on R2.
			const release =
				loaded.release ?? (await acquireUpload(loaded.weight, ADMISSION_WAIT_MS, 'completion'));
			release.consume();
			consuming = true;
			let ok: boolean;
			try {
				let compressed: Uint8Array | null;
				try {
					const prefetched = loaded.compressed;
					if (prefetched !== undefined) prefetchedChunks++;
					compressed =
						prefetched !== undefined
							? prefetched
							: await readCompletionChunk(
									object,
									loaded.get,
									{ ...loaded.details, prefetched: false },
									ctx,
									signal
								);
					compressedBytes += compressed?.byteLength ?? 0;
				} catch {
					throw new AdmissionError('Chunk storage temporarily unavailable', 5);
				}
				await initZstd();
				ok = await withWasmSlot(() =>
					withSpan(ctx, 'complete chunk verify', () =>
						measure('cdcVerify', async () => {
							if (!compressed) return false;
							try {
								return await zstdDecompressWith(compressed, chunk.size, async (raw) => {
									if (raw.length !== chunk.size) return false;
									const [chunkDigest] = await Promise.all([
										crypto.subtle.digest('SHA-256', raw as BufferSource),
										writer.write(raw as BufferSource)
									]);
									return toHex(chunkDigest) === chunk.hash;
								});
							} catch {
								return false;
							}
						})
					)
				);
			} finally {
				consuming = false;
				release();
			}
			if (!ok) {
				// Compare-and-set preserves a repair that moved the object while
				// this request was reading it. No deletion or publication here.
				await db.markChunkDamaged(env.ATTIC_DB, row.id, row.remote_file);
				vanished.push(chunk.hash);
				break;
			}
		}
		if (vanished.length > 0) {
			return json({ missing_chunk_hashes: vanished }, 409);
		}
		await writer.close();
		if (toHex(await digest.digest) !== stripSha256(info.nar_hash)) {
			return errorResponse(400, 'Assembled NAR hash mismatch');
		}
		verified = true;
	} finally {
		uploadShape(body.chunks.length, body.nar_size, compressedBytes, prefetchedChunks);
		if (!verified) {
			await writer.abort(new Error('verification stopped')).catch(() => {});
			await releaseChunkLocks(env, [...lockedByHash.values()]);
		}
		writer.releaseLock();
	}

	await measure('cdcPublish', () =>
		linkChunkedNarDeduped(
			env,
			info,
			cache.id,
			records,
			[...lockedByHash.values()],
			body.nar_size,
			deferTo(ctx)
		)
	);
	recordPush(env, info.cache, { deduplicated: false, narBytes: body.nar_size });
	invalidate();
	scheduleMarkUserPushed(env.ATTIC_DB, ctx, info.created_by);
	const fileSize = records.every((r) => r.fileSize != null)
		? records.reduce((sum, r) => sum + (r.fileSize ?? 0), 0)
		: null;
	return uploadedResult(fileSize, 0);
}

/**
 * linkChunkedNar writes one chunkref per records entry and releases each
 * lock once per entry — with repeated chunks the same row appears multiple
 * times, so locks (held once per unique row) are released separately.
 */
async function linkChunkedNarDeduped(
	env: Env,
	info: UploadNarInfo,
	cacheId: number,
	records: NarChunkRecord[],
	uniqueLocked: NarChunkRecord[],
	narSize: number,
	defer?: Defer
): Promise<void> {
	const releasable = new Set(uniqueLocked);
	const perRef = records.map((r) => ({ ...r, locked: releasable.delete(r) }));
	await linkChunkedNar(env, info, cacheId, 'zstd', perRef, narSize, defer);
}
