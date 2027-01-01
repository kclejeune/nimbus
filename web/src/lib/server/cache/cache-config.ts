// Cache configuration, ported from the Rust worker's cache_config.rs. The
// plain functions are shared: the router's HTTP handlers wrap them, and the
// admin UI calls them in-process (no more service-binding hop).

import { invalidateCacheRow } from './cache-lookup';
import { clearUpstreamsMemo, UPSTREAM_CONFIG_TAG } from './missing-paths';
import { validateCompressionConfig } from './compression/config';
import * as db from './db';
import { purgeTagsBestEffort } from './gc';
import { extractPublicKey, generateKeypair } from '../attic/signing';
import type { ExecutionContext } from './platform';
import { cacheTag, PUBLIC_NARS_TAG, ROOT_UPSTREAM_TAG, upstreamPassthroughTag } from './store';
import { CANDIDATES_TAG } from './metadata';
import { FULL_CONTROL, insertGrant } from '$lib/server/auth/grants';
import { CACHE_NAME_RE } from '$lib/utils';
import { isRecord } from '../request-body';

type Env = App.Platform['env'];

// Names that collide with root-proxy routes on the cache host, plus `gc`,
// which GC authorization once probed (see hasGcAuthority).
const RESERVED_CACHE_NAMES = new Set(['nar', 'nix-cache-info', 'gc']);

export class CacheConfigError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
	}
}

export interface CreateCacheOptions {
	is_public?: boolean;
	store_dir?: string;
	priority?: number;
	compression?: string;
	/** Days; null = unlimited. */
	retention_period?: number | null;
	upstream_cache_key_names?: string[];
	keypair?: { type: 'generate' } | { type: 'set'; keypair: string };
}

const STORE_DIR_MAX_CHARS = 256;
const UPSTREAM_KEY_NAMES_MAX = 64;
const UPSTREAM_KEY_NAME_MAX_CHARS = 256;
const KEYPAIR_MAX_CHARS = 1024;
const I32_MAX = 2 ** 31 - 1;
const U32_MAX = 2 ** 32 - 1;
const DAY_SECS = 86_400;

/**
 * Accept attic's enum encodings alongside nimbus's own, so a stock attic
 * client's create/configure bodies validate:
 *
 * - retention_period `"Global"` resets to the server default (unlimited in
 *   nimbus), and `{"Period": seconds}` becomes whole days, rounded up; attic's
 *   `Period(0)` disables time-based GC, which is also unlimited. The attic
 *   client sends `"Global"` on every configure that omits --retention-period,
 *   exactly as it does against attic.
 * - keypair `"Generate"` and `{"Keypair": "<secret>"}`.
 *
 * Malformed values pass through untouched for validateCacheOptions to reject.
 */
function fromAtticOptions(options: unknown): unknown {
	if (!isRecord(options)) return options;
	const o = { ...options };
	const retention = o.retention_period;
	if (retention === 'Global') {
		o.retention_period = null;
	} else if (isRecord(retention) && 'Period' in retention) {
		const secs = retention.Period;
		if (typeof secs === 'number' && Number.isInteger(secs) && secs >= 0 && secs <= U32_MAX) {
			o.retention_period = secs === 0 ? null : Math.ceil(secs / DAY_SECS);
		}
	}
	if (o.keypair === 'Generate') {
		o.keypair = { type: 'generate' };
	} else if (isRecord(o.keypair) && typeof o.keypair.Keypair === 'string') {
		o.keypair = { type: 'set', keypair: o.keypair.Keypair };
	}
	return o;
}

/** Shape and size of the option fields nimbus stores. Unknown fields are
 * tolerated: attic clients send some that nimbus ignores. */
function validateCacheOptions(options: unknown): asserts options is ConfigureCacheOptions {
	const bad = (message: string) => new CacheConfigError(400, message);
	if (options === null || typeof options !== 'object' || Array.isArray(options)) {
		throw bad('Cache options must be a JSON object');
	}
	const o = options as Record<string, unknown>;
	const int = (field: string, max: number, nullable: boolean) => {
		const v = o[field];
		if (v === undefined || (nullable && v === null)) return;
		if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) {
			throw bad(`${field} must be a non-negative integer (≤ ${max})${nullable ? ' or null' : ''}`);
		}
	};
	if (o.is_public !== undefined && typeof o.is_public !== 'boolean') {
		throw bad('is_public must be a boolean');
	}
	if (o.store_dir !== undefined) {
		if (typeof o.store_dir !== 'string' || !o.store_dir.startsWith('/')) {
			throw bad('store_dir must be an absolute path');
		}
		if (o.store_dir.length > STORE_DIR_MAX_CHARS) {
			throw bad(`store_dir exceeds ${STORE_DIR_MAX_CHARS} characters`);
		}
	}
	int('priority', I32_MAX, false);
	if (o.compression !== undefined && typeof o.compression !== 'string') {
		throw bad('compression must be a string');
	}
	int('retention_period', I32_MAX, true);
	int('retention_max_bytes', Number.MAX_SAFE_INTEGER, true);
	int('purge_broken_after_days', 3650, true);
	if (o.purge_broken_after_days === 0)
		throw bad('purge_broken_after_days must be at least 1 or null');
	if (o.upstream_cache_key_names !== undefined) {
		const names = o.upstream_cache_key_names;
		if (
			!Array.isArray(names) ||
			names.length > UPSTREAM_KEY_NAMES_MAX ||
			!names.every((n) => typeof n === 'string' && n.length <= UPSTREAM_KEY_NAME_MAX_CHARS)
		) {
			throw bad(
				`upstream_cache_key_names must be at most ${UPSTREAM_KEY_NAMES_MAX} strings of ≤ ${UPSTREAM_KEY_NAME_MAX_CHARS} characters`
			);
		}
	}
	const keypair = o.keypair as { type?: unknown; keypair?: unknown } | undefined;
	if (keypair?.type === 'set') {
		if (typeof keypair.keypair !== 'string' || keypair.keypair.length > KEYPAIR_MAX_CHARS) {
			throw bad(`keypair must be a string of ≤ ${KEYPAIR_MAX_CHARS} characters`);
		}
	}
}

/**
 * Create a cache with a fresh keypair; returns the public key.
 *
 * `grantFullControlTo` (a user id — the UI passes the session user, the API
 * the token's sub) receives an exact-name full-control grant so creators can
 * always manage what they created. Skipped silently when the id matches no
 * user row (e.g. atticadm-minted token subjects).
 */
export async function createCache(
	env: Env,
	name: string,
	body: CreateCacheOptions,
	grantFullControlTo?: string,
	ctx?: ExecutionContext
): Promise<{ public_key: string }> {
	if (!CACHE_NAME_RE.test(name) || RESERVED_CACHE_NAMES.has(name)) {
		throw new CacheConfigError(400, `Invalid cache name: ${name}`);
	}
	const options = fromAtticOptions(body);
	validateCacheOptions(options);

	const existing = await db.findCache(env.ATTIC_DB, name);
	if (existing) throw new CacheConfigError(409, `A cache named "${name}" already exists`);
	// A soft-deleted tombstone frees its name (and storage) on reuse.
	await db.purgeDeletedCache(env.ATTIC_DB, name);

	const compression = validateCompressionConfig(options.compression ?? 'zstd');
	if (!compression) {
		throw new CacheConfigError(400, `Unsupported compression: ${options.compression}`);
	}

	const keypair =
		options.keypair?.type === 'set' ? options.keypair.keypair : await generateKeypair(name);
	try {
		extractPublicKey(keypair);
	} catch (e) {
		throw new CacheConfigError(400, `Invalid keypair: ${e}`);
	}
	await db.createCacheRow(env.ATTIC_DB, {
		name,
		keypair,
		is_public: options.is_public ?? false,
		store_dir: options.store_dir ?? '/nix/store',
		priority: options.priority ?? 40,
		compression,
		retention_period: options.retention_period ?? null,
		upstream_cache_key_names: options.upstream_cache_key_names ?? []
	});
	// Evict any brief negative memo left by a serve that raced ahead of create.
	invalidateCacheRow(name);
	// The live-cache list feeds upstream resolution (the root union, persist
	// targets); other isolates rely on redirect fills reading it fresh.
	clearUpstreamsMemo();
	await purgeTagsBestEffort(ctx, [UPSTREAM_CONFIG_TAG, ROOT_UPSTREAM_TAG]);

	if (grantFullControlTo) {
		const user = await env.ATTIC_DB.prepare('SELECT 1 AS x FROM user WHERE id = ?1')
			.bind(grantFullControlTo)
			.first();
		if (user) {
			await insertGrant(env.ATTIC_DB, {
				subjectType: 'user',
				subjectId: grantFullControlTo,
				pattern: name,
				actions: FULL_CONTROL,
				actorId: grantFullControlTo,
				detail: 'auto:creator'
			});
		}
	}

	return { public_key: extractPublicKey(keypair) };
}

export interface ConfigureCacheOptions {
	is_public?: boolean;
	store_dir?: string;
	priority?: number;
	compression?: string;
	/** undefined = unchanged; null = clear. Days. */
	retention_period?: number | null;
	/** undefined = unchanged; null = clear. Compressed bytes. */
	retention_max_bytes?: number | null;
	/** Automatic nightly cleanup; undefined = unchanged, null = disabled. */
	purge_broken_after_days?: number | null;
	upstream_cache_key_names?: string[];
	keypair?: { type: 'generate' } | { type: 'set'; keypair: string };
}

/** The trust-affecting subset of ConfigureCacheOptions: signing identity,
 * visibility, and the client-side trust hints. Changing any of them needs
 * the trustAuthorized witness (admin session in the web UI, ct claim on the
 * API) — enforced HERE so no entry point can forget it. */
const TRUST_FIELDS = ['keypair', 'is_public', 'upstream_cache_key_names'] as const;

function touchesTrustFields(options: ConfigureCacheOptions): boolean {
	return TRUST_FIELDS.some((field) => field in options);
}

/**
 * Update cache settings; returns the new public key if the keypair changed.
 *
 * `authz.trustAuthorized` is the caller's translation of its local authority;
 * it is a separate parameter (never part of `options`) so a client body can't
 * smuggle it in. A rotated keypair purges the cache's edge entries itself
 * when `authz.ctx` is provided — every narinfo is re-signed.
 */
export async function configureCache(
	env: Env,
	name: string,
	body: ConfigureCacheOptions,
	authz: { trustAuthorized?: boolean; ctx?: ExecutionContext } = {}
): Promise<{ public_key?: string }> {
	const options = fromAtticOptions(body);
	validateCacheOptions(options);
	if (touchesTrustFields(options) && !authz.trustAuthorized) {
		throw new CacheConfigError(
			403,
			'Permission denied: keypair/visibility changes require trust-admin authority'
		);
	}
	const cache = await db.findCache(env.ATTIC_DB, name);
	if (!cache) throw new CacheConfigError(404, `Cache not found: ${name}`);

	let compression: string | undefined;
	if (options.compression !== undefined) {
		const validated = validateCompressionConfig(options.compression);
		if (!validated) {
			throw new CacheConfigError(400, `Unsupported compression: ${options.compression}`);
		}
		compression = validated;
	}

	let keypair: string | undefined;
	if (options.keypair?.type === 'generate') {
		keypair = await generateKeypair(name);
	} else if (options.keypair?.type === 'set') {
		try {
			extractPublicKey(options.keypair.keypair);
		} catch (e) {
			throw new CacheConfigError(400, `Invalid keypair: ${e}`);
		}
		keypair = options.keypair.keypair;
	}

	await db.updateCache(env.ATTIC_DB, name, {
		is_public: options.is_public,
		store_dir: options.store_dir,
		priority: options.priority,
		compression,
		...('retention_period' in options ? { retention_period: options.retention_period } : {}),
		...('retention_max_bytes' in options
			? { retention_max_bytes: options.retention_max_bytes }
			: {}),
		...('purge_broken_after_days' in options
			? { purge_broken_after_days: options.purge_broken_after_days }
			: {}),
		upstream_cache_key_names: options.upstream_cache_key_names,
		keypair
	});
	// Serve paths memoize the row; drop it so this isolate re-reads promptly.
	// Not instantaneous — a lookup already in flight can re-memoize the old
	// row — but staleness stays bounded by the memo TTL, here and in other
	// isolates alike.
	invalidateCacheRow(name);
	// Visibility and priority change which cache wins a root-proxy resolution
	// everywhere, so the shared candidate metadata goes with the local memo;
	// a public→private flip additionally withdraws already-cached public
	// bodies. Both purge regardless of whether the keypair changed.
	const tags: string[] = [];
	if (options.is_public !== undefined || options.priority !== undefined) {
		tags.push(CANDIDATES_TAG);
	}
	if (options.is_public !== undefined) tags.push(PUBLIC_NARS_TAG);
	if (options.priority !== undefined) {
		clearUpstreamsMemo();
		tags.push(UPSTREAM_CONFIG_TAG, ROOT_UPSTREAM_TAG);
	}
	// A rotated keypair re-signs every narinfo; evict the cache's cached
	// copies so clients don't fail signature verification until they expire.
	if (keypair) tags.push(cacheTag(name));
	if (tags.length > 0) await purgeTagsBestEffort(authz.ctx, tags);

	if (!keypair) return {};
	return { public_key: extractPublicKey(keypair) };
}

/** Soft-delete a cache (data retained until GC's abandoned-cache reap). */
export async function destroyCache(env: Env, name: string, ctx?: ExecutionContext): Promise<void> {
	const deleted = await db.softDeleteCache(env.ATTIC_DB, name);
	if (!deleted) throw new CacheConfigError(404, `Cache not found: ${name}`);
	invalidateCacheRow(name);
	clearUpstreamsMemo();
	// Admin-table side effect (deliberate boundary exception, like the creator
	// grant above): exact-name grants die with the cache, so re-creating the
	// name never inherits the old access list.
	await env.ATTIC_DB.prepare('DELETE FROM permission_grant WHERE pattern = ?1').bind(name).run();
	// Deleted caches must stop serving now, not when the narinfo max-age runs
	// out — the edge would otherwise keep answering for up to 90 days. Its
	// subscriptions also leave the root proxy's upstream union, so root
	// passthroughs and redirects resolved through them go too.
	await purgeTagsBestEffort(ctx, [
		cacheTag(name),
		PUBLIC_NARS_TAG,
		CANDIDATES_TAG,
		upstreamPassthroughTag(name),
		ROOT_UPSTREAM_TAG,
		UPSTREAM_CONFIG_TAG
	]);
}

/** Rename, keeping the keypair so existing signatures stay valid. */
export async function renameCache(
	env: Env,
	oldName: string,
	newName: string,
	ctx?: ExecutionContext
): Promise<void> {
	if (!CACHE_NAME_RE.test(newName) || RESERVED_CACHE_NAMES.has(newName)) {
		throw new CacheConfigError(400, `Invalid cache name: ${newName}`);
	}
	if (oldName === newName) {
		throw new CacheConfigError(400, 'New name matches the current name');
	}
	await db.purgeDeletedCache(env.ATTIC_DB, newName);
	const outcome = await db.renameCacheRow(env.ATTIC_DB, oldName, newName);
	if (outcome === 'not_found') throw new CacheConfigError(404, `Cache not found: ${oldName}`);
	if (outcome === 'conflict') {
		throw new CacheConfigError(409, `A cache named "${newName}" already exists`);
	}
	invalidateCacheRow(oldName);
	invalidateCacheRow(newName);
	clearUpstreamsMemo();
	// Exact-name grants follow the cache (glob grants are untouched). Minted
	// tokens are snapshots and do not follow — existing rule.
	await env.ATTIC_DB.prepare('UPDATE permission_grant SET pattern = ?2 WHERE pattern = ?1')
		.bind(oldName, newName)
		.run();
	await purgeTagsBestEffort(ctx, [
		CANDIDATES_TAG,
		UPSTREAM_CONFIG_TAG,
		ROOT_UPSTREAM_TAG,
		upstreamPassthroughTag(oldName)
	]);
}

/** The discovery document (attic-cache-info / GET cache-config), built from
 * the row read authorization was decided on. */
export function cacheInfo(cache: db.CacheRow, baseUrl: string): object {
	// Never fall back to the stored value: it holds the secret seed.
	let publicKey: string | null;
	try {
		publicKey = extractPublicKey(cache.keypair);
	} catch {
		publicKey = null;
	}

	let upstreamKeyNames: string[] = [];
	try {
		const parsed = JSON.parse(cache.upstream_cache_key_names);
		if (Array.isArray(parsed)) upstreamKeyNames = parsed;
	} catch {
		// tolerate malformed rows; the field is only a hint
	}

	return {
		// No trailing slash, like attic. Nix's daemon also accepts this form
		// when trusted-substituters lists the slashed one.
		substituter_endpoint: `${baseUrl}/${cache.name}`,
		api_endpoint: `${baseUrl}/`,
		public_key: publicKey,
		is_public: cache.is_public === 1,
		store_dir: cache.store_dir,
		priority: cache.priority,
		compression: cache.compression,
		purge_broken_after_days: cache.purge_broken_after_days,
		upstream_cache_key_names: upstreamKeyNames,
		// attic's RetentionPeriodConfig; its client rejects a bare number. Unset
		// is omitted rather than "Global": nimbus has no global default.
		...(cache.retention_period != null
			? { retention_period: { Period: Math.min(cache.retention_period * DAY_SECS, U32_MAX) } }
			: {}),
		retention_max_bytes: cache.retention_max_bytes,
		worker_capabilities: {
			preamble_nar_info: true,
			server_signing: true,
			server_compression: true,
			client_zstd_upload: true
		}
	};
}
