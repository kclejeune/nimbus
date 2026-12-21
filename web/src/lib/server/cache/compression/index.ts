// Server-side NAR compression for uploads. Supported: zstd (WASM), gzip
// (native CompressionStream), none. Brotli/xz are read-only legacies: NARs
// already stored with them still serve fine (bytes pass through), but new
// uploads to a cache configured with either fall back to zstd — the actual
// codec is recorded per-NAR, so narinfo output stays correct.

import { bytesToHex } from '../../attic/nix-base32';
import { Semaphore } from '../platform';
import { measure } from '../latency';
import { initZstd, zstdCompress } from './zstd';

export { initZstd, zstdDecompress, zstdDecompressWith } from './zstd';

/**
 * Shared per-isolate budget for WASM zstd work. Single-slot: WASM execution is
 * single-threaded, a single slot halves peak Emscripten heap growth, and it
 * prevents concurrent WASM allocations from detaching zero-copy HEAPU8 views
 * held across async WebCrypto digests in zstdDecompressWith.
 */
export const wasmMemorySlots = new Semaphore(1);

/** Run fn under a wasmMemorySlots slot, measuring contention separately from
 * the work holding it. */
export async function withWasmSlot<T>(fn: () => Promise<T> | T): Promise<T> {
	await measure('wasmWait', () => wasmMemorySlots.acquire());
	try {
		return await measure('wasmHold', async () => fn());
	} finally {
		wasmMemorySlots.release();
	}
}
export {
	extensionFor,
	uploadCompressionFor,
	validateCompressionConfig,
	type CompressionKind
} from './config';
import type { CompressionKind } from './config';

/** R2 multipart requires all non-final parts to be exactly the same size. */
export const TARGET_PART_SIZE = 8 * 1024 * 1024;
/** zstd streams are compressed in independent frames of this much input. */
const ZSTD_BLOCK_SIZE = 4 * 1024 * 1024;

/** Incremental compressor: feed chunks, collect output, then finish. */
export interface Compressor {
	transform(chunk: Uint8Array): Promise<Uint8Array[]>;
	finish(): Promise<Uint8Array[]>;
}

class NoneCompressor implements Compressor {
	async transform(chunk: Uint8Array): Promise<Uint8Array[]> {
		return [chunk];
	}
	async finish(): Promise<Uint8Array[]> {
		return [];
	}
}

/** Buffers input into 4MB blocks, emitting one independent zstd frame each. */
class ZstdCompressor implements Compressor {
	private buffer: Uint8Array[] = [];
	private buffered = 0;

	async transform(chunk: Uint8Array): Promise<Uint8Array[]> {
		this.buffer.push(chunk);
		this.buffered += chunk.length;
		const out: Uint8Array[] = [];
		while (this.buffered >= ZSTD_BLOCK_SIZE) {
			out.push(zstdCompress(this.takeBlock(ZSTD_BLOCK_SIZE)));
		}
		return out;
	}

	async finish(): Promise<Uint8Array[]> {
		if (this.buffered === 0) return [];
		return [zstdCompress(this.takeBlock(this.buffered))];
	}

	private takeBlock(size: number): Uint8Array {
		const block = new Uint8Array(size);
		let offset = 0;
		while (offset < size) {
			const head = this.buffer[0];
			const take = Math.min(head.length, size - offset);
			block.set(head.subarray(0, take), offset);
			offset += take;
			if (take === head.length) this.buffer.shift();
			else this.buffer[0] = head.subarray(take);
		}
		this.buffered -= size;
		return block;
	}
}

/** Wraps the native CompressionStream, draining output as it becomes available. */
class GzipCompressor implements Compressor {
	private writer: WritableStreamDefaultWriter<BufferSource>;
	private collected: Uint8Array[] = [];
	private pump: Promise<void>;

	constructor() {
		const stream = new CompressionStream('gzip');
		this.writer = stream.writable.getWriter();
		const reader = stream.readable.getReader();
		this.pump = (async () => {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				if (value) this.collected.push(value);
			}
		})();
	}

	async transform(chunk: Uint8Array): Promise<Uint8Array[]> {
		await this.writer.write(chunk as unknown as BufferSource);
		return this.collected.splice(0);
	}

	async finish(): Promise<Uint8Array[]> {
		await this.writer.close();
		await this.pump;
		return this.collected.splice(0);
	}
}

export async function makeCompressor(kind: CompressionKind): Promise<Compressor> {
	switch (kind) {
		case 'none':
			return new NoneCompressor();
		case 'gzip':
			return new GzipCompressor();
		case 'zstd':
			await initZstd();
			return new ZstdCompressor();
	}
}

/** Accumulates compressor output into exact TARGET_PART_SIZE parts. */
export class PartCollector {
	private buffer: Uint8Array[] = [];
	private buffered = 0;

	add(chunk: Uint8Array): Uint8Array[] {
		if (chunk.length === 0) return [];
		this.buffer.push(chunk);
		this.buffered += chunk.length;
		const parts: Uint8Array[] = [];
		while (this.buffered >= TARGET_PART_SIZE) {
			parts.push(this.take(TARGET_PART_SIZE));
		}
		return parts;
	}

	/** Remaining data as final parts (each ≤ TARGET_PART_SIZE, only last may be short). */
	flush(): Uint8Array[] {
		const parts: Uint8Array[] = [];
		while (this.buffered > 0) {
			parts.push(this.take(Math.min(this.buffered, TARGET_PART_SIZE)));
		}
		return parts;
	}

	private take(size: number): Uint8Array {
		const part = new Uint8Array(size);
		let offset = 0;
		while (offset < size) {
			const head = this.buffer[0];
			const take = Math.min(head.length, size - offset);
			part.set(head.subarray(0, take), offset);
			offset += take;
			if (take === head.length) this.buffer.shift();
			else this.buffer[0] = head.subarray(take);
		}
		this.buffered -= size;
		return part;
	}
}

export interface BufferedCompressionResult {
	data: Uint8Array;
	/** sha256 hex of the raw input. */
	narHash: string;
	narSize: number;
	/** sha256 hex of the compressed output. */
	fileHash: string;
	fileSize: number;
	kind: CompressionKind;
}

function toHex(buf: ArrayBuffer): string {
	return bytesToHex(new Uint8Array(buf));
}

/** Compress `input` without computing hashes; callers handle hashing outside
 * the WASM slot so async SHA-256 work does not hold the single WASM lock. */
export async function compressRawBytes(
	input: Uint8Array,
	kind: CompressionKind
): Promise<Uint8Array> {
	if (kind === 'none') return input;
	if (kind === 'zstd') {
		// The whole input is in hand: one frame, so matches span the full
		// buffer instead of stopping at the streaming path's block boundaries.
		await initZstd();
		return zstdCompress(input);
	}
	const compressor = await makeCompressor(kind);
	const parts = [...(await compressor.transform(input)), ...(await compressor.finish())];
	const total = parts.reduce((n, p) => n + p.length, 0);
	const data = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		data.set(part, offset);
		offset += part.length;
	}
	return data;
}

/** One-shot compression with dual hashing, for buffered (≤16MB) inputs.
 * verifiedNarHash may reuse a SHA-256 computed locally over this exact input;
 * callers must never pass an unverified client claim. */
export async function compressBuffer(
	input: Uint8Array,
	kind: CompressionKind,
	verifiedNarHash?: string
): Promise<BufferedCompressionResult> {
	const narHash =
		verifiedNarHash ?? toHex(await crypto.subtle.digest('SHA-256', input as BufferSource));
	const data = await compressRawBytes(input, kind);
	const fileHash =
		kind === 'none' ? narHash : toHex(await crypto.subtle.digest('SHA-256', data as BufferSource));
	return { data, narHash, narSize: input.length, fileHash, fileSize: data.length, kind };
}
