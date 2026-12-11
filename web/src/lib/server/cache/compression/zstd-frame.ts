// RFC 8878 zstd frame header validation.
//
// The vendored one-shot ZSTD_decompress_usingDict() decoder does not enforce
// streaming decoders' window-size ceiling (ZSTD_WINDOWLOG_LIMIT_DEFAULT = 27,
// 128 MiB, used by Nix via libarchive). Validating every frame's window size
// before persisting client-supplied zstd frames ensures uploaded objects are
// always readable by streaming Nix clients.

/** Default streaming window limit in zstd / libarchive (1 << 27 = 128 MiB). */
export const MAX_ZSTD_WINDOW_BYTES = 1 << 27;

/**
 * Walk every frame in a zstd stream (data and skippable) and verify each data
 * frame's declared window size does not exceed `maxWindow`. Returns an error
 * message string on violation or malformed framing, or null when valid.
 */
export function validateZstdWindowSizes(
	data: Uint8Array,
	maxWindow = MAX_ZSTD_WINDOW_BYTES
): string | null {
	let off = 0;
	let dataFrames = 0;
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

	while (off < data.byteLength) {
		if (off + 4 > data.byteLength) return 'Truncated zstd frame header';
		const magic = view.getUint32(off, true);
		off += 4;

		// Skippable frame: 0x184D2A50..0x184D2A5F (RFC 8878 §3.1.2).
		if ((magic & 0xfffffff0) === 0x184d2a50) {
			if (off + 4 > data.byteLength) return 'Truncated zstd skippable frame';
			const size = view.getUint32(off, true);
			off += 4;
			if (off + size > data.byteLength) return 'Truncated zstd skippable frame payload';
			off += size;
			continue;
		}

		if (magic !== 0xfd2fb528) return 'Invalid zstd frame magic';
		if (off >= data.byteLength) return 'Truncated zstd frame descriptor';
		const fhd = data[off++];
		const fcsFlag = (fhd >> 6) & 3;
		const singleSegment = (fhd >> 5) & 1;
		const reserved = (fhd >> 3) & 1;
		const checksumFlag = (fhd >> 2) & 1;
		const didFlag = fhd & 3;
		if (reserved !== 0) return 'Invalid zstd frame descriptor reserved bit';

		if (singleSegment === 0) {
			if (off >= data.byteLength) return 'Truncated zstd window descriptor';
			const wd = data[off++];
			const exp = wd >> 3;
			const mantissa = wd & 7;
			const base = 2 ** (10 + exp);
			const windowSize = base + (base / 8) * mantissa;
			if (windowSize > maxWindow) {
				return `zstd frame window size (${windowSize}) exceeds streaming limit (${maxWindow})`;
			}
		}

		const didSize = didFlag === 3 ? 4 : didFlag;
		if (off + didSize > data.byteLength) return 'Truncated zstd dictionary id';
		off += didSize;

		const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag;
		if (off + fcsSize > data.byteLength) return 'Truncated zstd frame content size';
		if (singleSegment === 1) {
			let fcs = 0;
			if (fcsSize === 1) fcs = data[off];
			else if (fcsSize === 2) fcs = view.getUint16(off, true) + 256;
			else if (fcsSize === 4) fcs = view.getUint32(off, true);
			else {
				const lo = view.getUint32(off, true);
				const hi = view.getUint32(off + 4, true);
				fcs = hi * 2 ** 32 + lo;
			}
			if (fcs > maxWindow) {
				return `zstd single-segment frame size (${fcs}) exceeds streaming limit (${maxWindow})`;
			}
		}
		off += fcsSize;

		// Walk blocks until Last_Block == 1 (RFC 8878 §3.1.1.2).
		for (;;) {
			if (off + 3 > data.byteLength) return 'Truncated zstd block header';
			const hdr = data[off] | (data[off + 1] << 8) | (data[off + 2] << 16);
			off += 3;
			const lastBlock = hdr & 1;
			const blockType = (hdr >> 1) & 3;
			const blockSize = hdr >> 3;
			if (blockType === 3) return 'Reserved zstd block type';
			const wireBlockBytes = blockType === 1 ? 1 : blockSize;
			if (off + wireBlockBytes > data.byteLength) return 'Truncated zstd block payload';
			off += wireBlockBytes;
			if (lastBlock === 1) break;
		}

		if (checksumFlag === 1) {
			if (off + 4 > data.byteLength) return 'Truncated zstd content checksum';
			off += 4;
		}
		dataFrames++;
	}

	return dataFrames > 0 ? null : 'Empty zstd stream';
}
