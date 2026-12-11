import { describe, expect, it } from 'vitest';
import { MAX_ZSTD_WINDOW_BYTES, validateZstdWindowSizes } from './zstd-frame';

/** Build a minimal syntactically valid RFC 8878 zstd frame with an empty raw
 * block and a controlled Window_Descriptor (singleSegment = 0). */
function makeFrameWithWindow(exp: number, mantissa = 0, checksum = false): Uint8Array {
	const fhd = checksum ? 0x04 : 0x00; // singleSegment=0, did=0, fcs=0
	const wd = ((exp & 0x1f) << 3) | (mantissa & 0x07);
	const bytes = [
		0x28,
		0xb5,
		0x2f,
		0xfd, // zstd magic
		fhd,
		wd,
		0x01,
		0x00,
		0x00 // Last_Block=1, Block_Type=0 (raw), Block_Size=0
	];
	if (checksum) bytes.push(0, 0, 0, 0);
	return new Uint8Array(bytes);
}

function makeSkippableFrame(payloadLen: number): Uint8Array {
	const out = new Uint8Array(8 + payloadLen);
	const view = new DataView(out.buffer);
	view.setUint32(0, 0x184d2a55, true);
	view.setUint32(4, payloadLen, true);
	return out;
}

describe('validateZstdWindowSizes', () => {
	it('accepts frames up to the 128 MiB streaming window limit (windowLog 27)', () => {
		// exp = 17 => windowBase = 2^(10+17) = 2^27 = 128 MiB.
		expect(validateZstdWindowSizes(makeFrameWithWindow(17, 0))).toBeNull();
		expect(validateZstdWindowSizes(makeFrameWithWindow(12, 5, true))).toBeNull();
		expect(MAX_ZSTD_WINDOW_BYTES).toBe(1 << 27);
	});

	it('rejects frames whose window size exceeds the streaming limit', () => {
		// exp = 17, mantissa = 1 => 128 MiB + 16 MiB = 144 MiB > 128 MiB.
		expect(validateZstdWindowSizes(makeFrameWithWindow(17, 1))).toMatch(/window size/);
		// exp = 18 => 256 MiB > 128 MiB.
		expect(validateZstdWindowSizes(makeFrameWithWindow(18, 0))).toMatch(/window size/);
	});

	it('walks concatenated and skippable frames and catches a bad trailing frame', () => {
		const good = makeFrameWithWindow(10, 0);
		const skip = makeSkippableFrame(6);
		const bad = makeFrameWithWindow(20, 0);

		const allGood = new Uint8Array(skip.length + good.length + good.length);
		allGood.set(skip, 0);
		allGood.set(good, skip.length);
		allGood.set(good, skip.length + good.length);
		expect(validateZstdWindowSizes(allGood)).toBeNull();

		const mixed = new Uint8Array(good.length + skip.length + bad.length);
		mixed.set(good, 0);
		mixed.set(skip, good.length);
		mixed.set(bad, good.length + skip.length);
		expect(validateZstdWindowSizes(mixed)).toMatch(/window size/);
	});

	it('rejects empty, skippable-only, and truncated streams', () => {
		expect(validateZstdWindowSizes(new Uint8Array())).toMatch(/Empty/);
		expect(validateZstdWindowSizes(makeSkippableFrame(4))).toMatch(/Empty/);
		expect(validateZstdWindowSizes(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]))).toMatch(/Truncated/);
	});
});
