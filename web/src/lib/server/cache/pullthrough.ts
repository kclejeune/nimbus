// Pull-through persistence (mode=persist upstreams): when a read miss is
// served from an upstream, ingest the path into the local cache in the
// background so future reads are local, re-signed with the cache's key, and
// immune to the upstream's GC.
//
// Ingestion drives the NATIVE upload pipeline: the compressed NAR is
// downloaded, decompressed, verified against the signed NarHash, and stored
// exactly like a client push — FastCDC-chunked past NAR_CHUNK_THRESHOLD,
// recompressed per the cache's compression config. Paths the pipeline cannot
// take (upstream compression other than zstd/uncompressed — there is no xz
// decoder in the worker — or NARs beyond the in-memory caps) stay
// redirect-tier for reads, and their UNPERSISTABLE verdict makes push
// filtering report them missing so the next client push stores them
// natively.
//
// The whole ingest rides the gateway's waitUntil (roughly 30 s of wall clock
// after the response); a kill mid-pipeline is safe — a P-state nar row is
// reaped after its grace period, stale chunk holds recover after a day, and
// the cooldown memo retries in 5 minutes.
//
// This module may import upload.ts/compression (zstd.wasm): it is reachable
// only from router.ts, which is bundled by wrangler alone — never by Vite
// (see worker-entry.ts).

import { parseNarInfo, parsedNarInfoSignatureValid } from '../attic/narinfo';
import { resolveNarUrl } from '../attic/nar-url';
import { bytesToHex, sha256HexDigest } from '../attic/nix-base32';
import { initZstd, uploadCompressionFor, withWasmSlot, zstdDecompress } from './compression';
import { NAR_CHUNK_THRESHOLD } from './chunking';
import { recordGuard } from './metrics';
import {
	PERSIST_MAX_COMPRESSED_BYTES,
	PERSIST_MAX_NAR_BYTES,
	persistIngestible,
	recordVerdicts,
	VERDICT_UNPERSISTABLE
} from './missing-paths';
import { readAll, type ExecutionContext } from './platform';
import { invalidateAfterUpload } from './store';
import { TtlMemo } from './ttl-memo';
import {
	PublicationRejectedError,
	finishDeduplicated,
	handleBufferedUpload,
	handleStreamingUpload,
	MAX_BUFFERED_SIZE,
	probeNar,
	UPLOAD_SLOT_BYTES,
	uploadMemory,
	tryLockNarProbed,
	type UploadNarInfo
} from './upload';

type Env = App.Platform['env'];

/** A stalled upstream must not eat the whole waitUntil budget. */
const NAR_FETCH_TIMEOUT_MS = 20_000;

// The persist markers ride edge-cached passthroughs, so every hit re-asks
// until ingestion lands and evicts the entry. This memo collapses the
// re-asks (and concurrent duplicate downloads) within an isolate; entries
// are recorded at ingest start, so a failed or unpersistable attempt retries
// only after the cooldown.
const INGEST_COOLDOWN_MS = 5 * 60 * 1000;
const INGEST_MEMO_MAX_ENTRIES = 10_000;
const recentIngests = new TtlMemo<true>(INGEST_COOLDOWN_MS, INGEST_MEMO_MAX_ENTRIES);

/**
 * One unit of colo-wide pull-through budget. Fails closed on binding errors
 * (ingestion is speculative background work, like prefetch); an absent
 * binding (dev/tests) is unlimited.
 */
async function takeIngestBudget(env: Env): Promise<boolean> {
	if (!env.INGEST_LIMITER) return true;
	try {
		const { success } = await env.INGEST_LIMITER.limit({ key: 'ingest' });
		if (!success) recordGuard(env, 'ingest');
		return success;
	} catch {
		return false;
	}
}

/**
 * Ingest one upstream-served path into `cacheName`. Best-effort and
 * idempotent: failures are logged and the passthrough keeps serving; the next
 * edge revalidation retriggers. Runs under the GATEWAY's ctx.waitUntil (the
 * store's RPC context cannot outlive its session). Only the upstream URL is
 * needed — the narinfo text was already signature-verified by the store.
 */
export async function persistUpstreamPath(
	env: Env,
	ctx: ExecutionContext | undefined,
	cacheName: string,
	upstreamUrl: string,
	narinfoText: string
): Promise<void> {
	const parsed = parseNarInfo(narinfoText);
	if (!parsed?.url) return;
	const narUrl = resolveNarUrl(upstreamUrl, parsed.url);
	if (!narUrl) return;
	const storePathHash = (parsed.storePath.split('/').pop() ?? '').slice(0, 32);
	if (storePathHash.length !== 32) return;

	const memoKey = `${cacheName}:${storePathHash}`;
	if (recentIngests.get(memoKey)) return;
	recentIngests.set(memoKey, true);

	// Colo-wide budget before any D1 work: ingest markers ride anonymous read
	// traffic, and each ingest costs seconds of CPU plus R2/D1 writes — a
	// flood of distinct upstream-present paths must not schedule unbounded
	// downloads. A refusal is not a cooldown (the memo is cleared), so later
	// re-asks retry once the window rolls; ingestion stays best-effort either
	// way.
	if (!(await takeIngestBudget(env))) {
		recentIngests.delete(memoKey);
		return;
	}

	// Bytes are only buffered from the NAR fetch onward, so the memory slot
	// is taken there (below), after the D1 checks that decide whether this
	// ingest happens at all; taking it here held it through five round-trips
	// and an upstream TTFB while pushes queued behind nothing.
	let holdsSlot = false;
	try {
		// The persist marker rode an edge-cached response, so re-check the
		// registry on the primary before acting on it, fetching cache config
		// and existing-object status in the same single round trip.
		const narHashHex = sha256HexDigest(parsed.narHash);
		const probe = narHashHex ? probeNar(env, `sha256:${narHashHex}`, ctx) : Promise.resolve(null);
		probe.catch(() => {});
		const registered = await env.ATTIC_DB.prepare(
			'SELECT u.id AS upstream_id, u.public_key, c.id AS cache_id, c.name AS cache_name, ' +
				'c.compression AS cache_compression, ' +
				"EXISTS(SELECT 1 FROM object o JOIN nar n ON n.id = o.nar_id WHERE o.cache_id = c.id AND o.store_path_hash = ?3 AND n.state = 'V') AS already_exists " +
				'FROM upstream u JOIN cache c ON c.name = ?2 ' +
				'LEFT JOIN cache_upstream cu ON cu.cache_id = c.id AND cu.upstream_id = u.id ' +
				"WHERE u.url = ?1 AND c.deleted_at IS NULL AND COALESCE(cu.mode, u.default_mode) = 'persist'"
		)
			.bind(upstreamUrl, cacheName, storePathHash)
			.first<{
				upstream_id: number;
				public_key: string;
				cache_id: number;
				cache_name: string;
				cache_compression: string;
				already_exists: number;
			}>();
		if (!registered || !(await parsedNarInfoSignatureValid(parsed, registered.public_key))) {
			console.warn(`pullthrough: upstream ${upstreamUrl} no longer registered; skipping ingest`);
			return;
		}

		// Ground truth for the push filter: an unpersistable entry is recorded
		// so get-missing-paths stops relying on an ingestion that cannot happen
		// (this also corrects verdicts probed without ingestibility knowledge).
		if (!persistIngestible(parsed)) {
			await recordVerdicts(
				env.ATTIC_DB,
				registered.upstream_id,
				[{ hash: storePathHash, verdict: VERDICT_UNPERSISTABLE }],
				env
			).catch(() => {});
			return;
		}

		if (!narHashHex) {
			console.warn(`pullthrough: unsupported NarHash ${parsed.narHash} for ${storePathHash}`);
			return;
		}
		if (registered.already_exists) return;
		const compression = parsed.compression ?? 'none';
		const cache = {
			id: registered.cache_id,
			name: registered.cache_name,
			compression: registered.cache_compression
		};

		const info: UploadNarInfo = {
			publishTrust: {
				upstreamId: registered.upstream_id,
				publicKey: registered.public_key,
				url: upstreamUrl
			},
			cache: cacheName,
			store_path_hash: storePathHash,
			store_path: parsed.storePath,
			references: parsed.references,
			system: parsed.system,
			deriver: parsed.deriver,
			// The upstream's sigs ride along for completeness; serving re-signs
			// with the cache keypair and ignores these while a keypair exists.
			sigs: parsed.sigs,
			ca: parsed.ca,
			nar_hash: `sha256:${narHashHex}`,
			source: `pullthrough:${upstreamUrl}`,
			created_by: null
		};

		// Whole-NAR dedup: an existing valid NAR just gains another object row.
		// Unlike client pushes there is no possession to prove — the metadata
		// was signature-verified against the upstream's key, and a fresh ingest
		// below verifies the actual bytes against the signed NarHash.
		const existingNar = await tryLockNarProbed(env, info.nar_hash, probe);
		if (existingNar) {
			await finishDeduplicated(env, info, cache.id, existingNar.id);
			await invalidateAfterUpload(ctx, cache, storePathHash, info.nar_hash);
			return;
		}

		// Speculative work never queues behind pushes. A later marker can retry.
		holdsSlot = uploadMemory.tryAcquire(UPLOAD_SLOT_BYTES);
		if (!holdsSlot) {
			recentIngests.delete(memoKey);
			return;
		}
		const res = await fetch(narUrl, {
			signal: AbortSignal.timeout(NAR_FETCH_TIMEOUT_MS)
		});
		if (res.status !== 200 || !res.body) {
			await res.body?.cancel().catch(() => {});
			console.warn(`pullthrough: NAR fetch ${narUrl} returned ${res.status}`);
			return;
		}
		const downloadCap =
			compression === 'none' ? PERSIST_MAX_NAR_BYTES : PERSIST_MAX_COMPRESSED_BYTES;
		const headerLen = res.headers.get('content-length');
		const expectedSize =
			headerLen != null && /^\d+$/.test(headerLen) ? Number(headerLen) : undefined;
		let downloaded: Uint8Array | null = await readAll(res.body, downloadCap, expectedSize, {
			batch: true
		});
		if (!downloaded) {
			console.warn(`pullthrough: ${parsed.storePath} exceeded the download cap; skipped`);
			return;
		}
		// Transfer integrity when the narinfo names the compressed file's hash.
		const fileHashHex = parsed.fileHash ? sha256HexDigest(parsed.fileHash) : null;
		let verifiedFileHash: string | undefined;
		if (fileHashHex) {
			const digest = bytesToHex(
				new Uint8Array(await crypto.subtle.digest('SHA-256', downloaded as BufferSource))
			);
			if (digest !== fileHashHex) {
				console.warn(`pullthrough: ${parsed.storePath} FileHash mismatch; skipped`);
				return;
			}
			verifiedFileHash = digest;
		}

		let raw = downloaded;
		if (compression === 'zstd') {
			await initZstd();
			// The signed NarSize bounds the destination buffer (persistIngestible
			// already capped it), so the WASM heap grows to the expected size
			// instead of the global cap; larger-than-declared content fails the
			// decompress, which is a correct rejection of bytes that contradict
			// the signed narinfo.
			raw = await withWasmSlot(() => zstdDecompress(raw, parsed.narSize));
		}

		// Reuse the upstream's compressed bytes directly when the codec matches
		// and the NAR stays single-chunk (< NAR_CHUNK_THRESHOLD), avoiding a
		// multi-second WASM level-9 recompression pass.
		const kind = uploadCompressionFor(cache.compression);
		const precompressed =
			compression === kind && raw.length < NAR_CHUNK_THRESHOLD
				? { data: downloaded, fileHash: verifiedFileHash }
				: undefined;
		if (!precompressed) downloaded = null;

		// The native pipeline from here: NarHash verification, FastCDC chunking
		// past the threshold, recompression per cache config, row linking. Large
		// bodies go through the streaming path, whose bounded chunk admission
		// keeps peak memory flat.
		const response =
			raw.length > MAX_BUFFERED_SIZE
				? await handleStreamingUpload(
						env,
						new Response(raw as unknown as BodyInit).body!,
						info,
						cache.id,
						kind
					)
				: await handleBufferedUpload(env, info, cache.id, kind, raw, undefined, precompressed);
		if (!response.ok) {
			console.warn(`pullthrough: pipeline rejected ${parsed.storePath}: ${await response.text()}`);
			return;
		}

		// Evict the passthrough narinfos (per-cache tag and the root proxy's
		// upstream namespace), so the next read populates the local entry.
		await invalidateAfterUpload(ctx, cache, storePathHash, info.nar_hash);
		console.log(
			`pullthrough: persisted ${parsed.storePath} (${raw.length} bytes raw) into ${cacheName}`
		);
	} catch (e) {
		// A rejected publication is an outcome, not a failure: the trust
		// re-check at publication time found the upstream's key, URL,
		// subscription or the cache changed since ingest began. Nothing was
		// published and nothing is invalidated; the passthrough keeps serving.
		if (e instanceof PublicationRejectedError) console.warn(`pullthrough: ${e.message}`);
		else console.warn(`pullthrough: ingest into ${cacheName} from ${upstreamUrl} failed: ${e}`);
	} finally {
		if (holdsSlot) uploadMemory.release(UPLOAD_SLOT_BYTES);
	}
}
