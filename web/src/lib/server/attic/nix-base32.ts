// Nix's custom base32: alphabet omits e/o/u/t, digits emitted from the most
// significant bits down (reverse of RFC 4648).

const ALPHABET = '0123456789abcdfghijklmnpqrsvwxyz';

const BASE32_DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) BASE32_DECODE[ALPHABET.charCodeAt(i)] = i;

const HEX_TABLE: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

const HEX_NIBBLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_NIBBLE[48 + i] = i;
for (let i = 0; i < 6; i++) {
	HEX_NIBBLE[65 + i] = 10 + i;
	HEX_NIBBLE[97 + i] = 10 + i;
}

export function toNixBase32(bytes: Uint8Array): string {
	if (bytes.length === 0) return '';
	const len = Math.ceil((bytes.length * 8) / 5);
	let out = '';
	for (let n = len - 1; n >= 0; n--) {
		const b = n * 5;
		const i = b >> 3;
		const j = b & 7;
		const c = (bytes[i] >> j) | (i + 1 < bytes.length ? bytes[i + 1] << (8 - j) : 0);
		out += ALPHABET[c & 0x1f];
	}
	return out;
}

/** Decode Nix base32 (inverse of toNixBase32). Throws on invalid characters
 * or non-zero padding bits. */
export function fromNixBase32(s: string): Uint8Array {
	const size = Math.floor((s.length * 5) / 8);
	const bytes = new Uint8Array(size);
	for (let n = 0; n < s.length; n++) {
		const code = s.charCodeAt(s.length - n - 1);
		const digit = code < 128 ? BASE32_DECODE[code] : -1;
		if (digit === -1) throw new Error(`Invalid nix-base32 character: ${s[s.length - n - 1]}`);
		const b = n * 5;
		const i = b >> 3;
		const j = b & 7;
		bytes[i] |= (digit << j) & 0xff;
		const carry = digit >> (8 - j);
		if (i + 1 < size) bytes[i + 1] |= carry;
		else if (carry !== 0) throw new Error('Invalid nix-base32 padding');
	}
	return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += HEX_TABLE[bytes[i]];
	return out;
}

export function hexToBytes(hex: string): Uint8Array {
	const len = hex.length >> 1;
	const bytes = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const c1 = hex.charCodeAt(i * 2);
		const c2 = hex.charCodeAt(i * 2 + 1);
		const hi = c1 < 128 ? HEX_NIBBLE[c1] : -1;
		const lo = c2 < 128 ? HEX_NIBBLE[c2] : -1;
		bytes[i] = hi >= 0 && lo >= 0 ? (hi << 4) | lo : parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

const HEX64 = /^[0-9a-f]{64}$/;
const NIX_BASE32_52 = /^[0-9a-df-np-sv-z]{52}$/;

/** The digest without its `sha256:` prefix (untouched if it has none). */
export function stripSha256(hash: string): string {
	return hash.startsWith('sha256:') ? hash.slice('sha256:'.length) : hash;
}

/**
 * The raw hex digest of a typed sha256 hash ("sha256:<64 hex>" or
 * "sha256:<52 nix-base32>"); null for any other format. The inverse
 * normalization of convertHashToBase32.
 */
export function sha256HexDigest(hash: string): string | null {
	if (!hash.startsWith('sha256:')) return null;
	const value = hash.slice('sha256:'.length).toLowerCase();
	if (HEX64.test(value)) return value;
	if (NIX_BASE32_52.test(value)) {
		try {
			return bytesToHex(fromNixBase32(value));
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * Convert a typed hash ("sha256:<64 hex>") to Nix base32 ("sha256:<52 base32>").
 * Hashes already in base32, or in any unrecognized format, pass through as-is.
 */
export function convertHashToBase32(hash: string): string {
	const colon = hash.indexOf(':');
	if (colon === -1) return hash;
	const type = hash.slice(0, colon);
	const value = hash.slice(colon + 1);
	if (value.length === 64 && /^[0-9a-fA-F]+$/.test(value)) {
		return `${type}:${toNixBase32(hexToBytes(value))}`;
	}
	return hash;
}
