// @ts-nocheck
import { Module } from '../module';
import { isError } from '../errors';
let dctx = 0;
function decompressInto(buf, dstCapacity) {
	const malloc = Module['_malloc'];
	const free = Module['_free'];
	const src = malloc(buf.byteLength);
	Module.HEAP8.set(buf, src);
	const dst = malloc(dstCapacity);
	try {
		if (!dctx && Module['_ZSTD_createDCtx'] && Module['_ZSTD_decompress_usingDict']) {
			dctx = Module['_ZSTD_createDCtx']();
		}
		const sizeOrError = dctx
			? Module['_ZSTD_decompress_usingDict'](dctx, dst, dstCapacity, src, buf.byteLength, 0, 0)
			: Module['_ZSTD_decompress'](dst, dstCapacity, src, buf.byteLength);
		if (isError(sizeOrError)) {
			throw new Error(`Failed to decompress with code ${sizeOrError}`);
		}
		return {
			view: new Uint8Array(Module.HEAPU8.buffer, dst, sizeOrError),
			release: () => {
				free(dst, dstCapacity);
				free(src, buf.byteLength);
			}
		};
	} catch (e) {
		free(dst, dstCapacity);
		free(src, buf.byteLength);
		throw e;
	}
}
export const decompress = (buf, dstCapacity) => {
	const { view, release } = decompressInto(buf, dstCapacity);
	try {
		return view.slice();
	} finally {
		release();
	}
};
/** Decompress into the WASM heap and pass a zero-copy view to `fn`. Callers
 * must hold the single-slot WASM lock and must not allocate on the WASM heap
 * while `fn` runs (a memory.grow would detach the view's backing buffer). */
export const decompressWith = async (buf, dstCapacity, fn) => {
	const { view, release } = decompressInto(buf, dstCapacity);
	try {
		return await fn(view);
	} finally {
		release();
	}
};
