// @ts-nocheck
import { Module } from '../module';
import { isError } from '../errors';
let cctx = 0;
const compressBound = (size) => {
	const bound = Module['_ZSTD_compressBound'];
	return bound(size);
};
export const compress = (buf, level) => {
	const bound = compressBound(buf.byteLength);
	const malloc = Module['_malloc'];
	const compressed = malloc(bound);
	const src = malloc(buf.byteLength);
	Module.HEAP8.set(buf, src);
	const free = Module['_free'];
	try {
		if (!cctx && Module['_ZSTD_createCCtx'] && Module['_ZSTD_compress_usingDict']) {
			cctx = Module['_ZSTD_createCCtx']();
		}
		const lvl = level !== null && level !== void 0 ? level : 3;
		const sizeOrError = cctx
			? Module['_ZSTD_compress_usingDict'](cctx, compressed, bound, src, buf.byteLength, 0, 0, lvl)
			: Module['_ZSTD_compress'](compressed, bound, src, buf.byteLength, lvl);
		if (isError(sizeOrError)) {
			throw new Error(`Failed to compress with code ${sizeOrError}`);
		}
		const data = new Uint8Array(Module.HEAPU8.buffer, compressed, sizeOrError).slice();
		free(compressed, bound);
		free(src, buf.byteLength);
		return data;
	} catch (e) {
		free(compressed, bound);
		free(src, buf.byteLength);
		throw e;
	}
};
