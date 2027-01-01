import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleCacheApi } from './router';
import { invalidateAfterUpload, serveStore } from './store';
import { testDatabase } from './test-db';
import { invalidateCacheRow } from './cache-lookup';
import {
	clearCandidateMemos,
	resolveCandidates,
	serveCandidates,
	readFreshCandidates,
	chargeBackendRead,
	internalRequest
} from './metadata';
import { clearUpstreamsMemo, PERSIST_MAX_NAR_BYTES } from './missing-paths';
import { configureCache } from './cache-config';
import { getProxyKeypair } from './proxy';
import * as proxy from './proxy';
import { extractPublicKey, generateKeypair } from '../attic/signing';
import * as signing from '../attic/signing';
import { buildNarInfo, narInfoSignatureValid } from '../attic/narinfo';
import { mintAtticToken } from '../attic-token';
import { persistUpstreamPath } from './pullthrough';
import * as db from './db';
import type { ExecutionContext } from './platform';
import { readStoreMetadata, STORE_HEADER_TIMEOUT_MS } from './store-transport';

vi.mock('./compression', async () => (await import('./test-db')).fakeCompression());
vi.mock('./pullthrough', () => ({ persistUpstreamPath: vi.fn(async () => {}) }));

const fixture = testDatabase();
const env = {
	ATTIC_DB: fixture.db,
	CACHE_BASE_URL: 'https://cache.test',
	JWT_HS256_SECRET_BASE64: btoa('anonymous-narinfo-tests')
} as unknown as App.Platform['env'];
let sequence = 0;
const freshHash = () => (sequence++).toString().padStart(32, '0');
const route = (hash: string) => `/_anonymous_narinfo_v2/${hash}`;

function edge() {
	const entries = new Map<string, { text: string; headers: Headers; storedAt: number }>();
	const tasks: Promise<unknown>[] = [];
	const purge = async (tags: string[]) => {
		for (const [path, entry] of entries) {
			if (
				entry.headers
					.get('Cache-Tag')
					?.split(',')
					.some((tag) => tags.includes(tag))
			)
				entries.delete(path);
		}
	};
	const fetch = vi.fn(async (request: Request) => {
		const url = new URL(request.url);
		const path = url.pathname + url.search;
		const cached = entries.get(path);
		if (cached)
			return new Response(cached.text, {
				headers: {
					...Object.fromEntries(cached.headers),
					'CF-Cache-Status': 'HIT',
					Age: String(Math.floor((Date.now() - cached.storedAt) / 1000))
				}
			});
		const response = await serveStore(request, env, ctx);
		const text = await response.text();
		if (response.ok && response.headers.get('Cache-Control')?.startsWith('public'))
			entries.set(path, { text, headers: new Headers(response.headers), storedAt: Date.now() });
		return new Response(text, response);
	});
	const ctx = {
		exports: { CachedStore: { fetch, purgeTags: purge, enqueuePurgeTags: purge } },
		waitUntil: (task: Promise<unknown>) => void tasks.push(task)
	} as unknown as ExecutionContext;
	const get = (hash: string, headers?: HeadersInit) =>
		handleCacheApi(new Request(`${env.CACHE_BASE_URL}/${hash}.narinfo`, { headers }), env, ctx);
	return { get, ctx, fetch, entries, tasks };
}

function hold(hash: string, cacheId = 1, suffix = 'test') {
	fixture.sqlite
		.prepare(
			"INSERT INTO nar (state,nar_hash,nar_size,compression,created_at) VALUES ('V', ?, 1, 'zstd', datetime('now'))"
		)
		.run(`sha256:${'b'.repeat(64)}`);
	fixture.sqlite
		.prepare(
			"INSERT INTO object (cache_id,nar_id,store_path_hash,store_path,created_at) VALUES (?, last_insert_rowid(), ?, ?, datetime('now'))"
		)
		.run(cacheId, hash, `/nix/store/${hash}-${suffix}`);
}

async function upstream(hash: string, mode = 'redirect', narSize = 100) {
	const key = await generateKeypair('upstream');
	const text = await buildNarInfo(
		{
			store_path: `/nix/store/${hash}-upstream`,
			refs: '[]',
			sigs: '[]',
			system: null,
			deriver: null,
			ca: null
		},
		{ nar_hash: `sha256:${'c'.repeat(64)}`, nar_size: narSize, compression: 'zstd' },
		[],
		key
	);
	fixture.sqlite
		.prepare(
			"INSERT INTO upstream (url,public_key,ttl,default_mode,enforced,position,nix_default,created_at) VALUES ('https://upstream.test/cache', ?, 3600, ?, 0, 0, 0, datetime('now'))"
		)
		.run(extractPublicKey(key), mode);
	const fetch = vi.fn(async () => new Response(text));
	vi.stubGlobal('fetch', fetch);
	return { text, key, fetch };
}

beforeEach(() => {
	invalidateCacheRow();
	clearCandidateMemos();
	clearUpstreamsMemo();
	fixture.sqlite.exec(
		'DELETE FROM object; DELETE FROM nar; DELETE FROM cache_upstream; DELETE FROM cache; DELETE FROM upstream_check; DELETE FROM upstream;'
	);
	fixture.sqlite.exec(
		"INSERT INTO cache (id,name,keypair,is_public,compression,created_at) VALUES (1,'test','',1,'zstd',datetime('now'))"
	);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

it('serves local narinfo in one warm loopback, with no D1 read on a warm hit', async () => {
	const hash = freshHash();
	hold(hash);
	const { get, fetch } = edge();
	const first = await get(hash);
	const text = await first.text();
	expect(await narInfoSignatureValid(text, extractPublicKey(await getProxyKeypair(env)))).toBe(
		true
	);
	expect(text).toContain(`StorePath: /nix/store/${hash}-test`);
	expect(text).not.toContain('winnerId');
	expect(first.headers.has('X-Nimbus-Filled-At')).toBe(false);
	const prepare = vi.spyOn(fixture.db, 'prepare');
	expect(await (await get(hash)).text()).toBe(text);
	expect(prepare).not.toHaveBeenCalled();
	expect(fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
		route(hash),
		`/_proxy/test/${hash}.narinfo`,
		route(hash)
	]);
});

it.each(['both lookups', 'envelope lookup', 'body lookup'] as const)(
	'retries proxy signing on the next anonymous request after failure of %s',
	async (failure) => {
		const hash = freshHash();
		hold(hash);
		const keypair = await getProxyKeypair(env);
		const publicKey = extractPublicKey(keypair);
		const lookup = vi.spyOn(proxy, 'getProxyKeypair').mockResolvedValue(keypair);
		const unavailable = new Error('temporary proxy-key lookup failure');
		if (failure === 'body lookup') lookup.mockResolvedValueOnce(keypair);
		else lookup.mockRejectedValueOnce(unavailable);
		if (failure === 'envelope lookup') lookup.mockResolvedValueOnce(keypair);
		else lookup.mockRejectedValueOnce(unavailable);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { get, entries } = edge();
		const fallback = await get(hash);
		expect(fallback.status).toBe(200);
		expect(await narInfoSignatureValid(await fallback.text(), publicKey)).toBe(
			failure === 'envelope lookup'
		);
		expect(entries.has(route(hash))).toBe(false);
		if (failure !== 'envelope lookup')
			expect([...entries.keys()].filter((path) => !path.startsWith('/_meta/'))).toEqual([]);
		const recovered = await get(hash);
		expect(recovered.status).toBe(200);
		expect(await narInfoSignatureValid(await recovered.text(), publicKey)).toBe(true);
		expect(entries.has(route(hash))).toBe(true);
		const reads = lookup.mock.calls.length;
		expect(await narInfoSignatureValid(await (await get(hash)).text(), publicKey)).toBe(true);
		expect(lookup).toHaveBeenCalledTimes(reads);
	}
);

it('does not cache a stored-signature fallback when proxy signing itself fails', async () => {
	const hash = freshHash();
	hold(hash);
	fixture.sqlite.exec(`UPDATE object SET sigs = '["foreign:AAAA"]'`);
	const publicKey = extractPublicKey(await getProxyKeypair(env));
	vi.spyOn(signing, 'signMessage').mockRejectedValueOnce(new Error('temporary signing failure'));
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	const { get, entries } = edge();
	const fallback = await get(hash);
	expect(fallback.status).toBe(200);
	expect(await fallback.text()).toContain('Sig: foreign:AAAA');
	expect(
		[...entries.keys()].filter(
			(path) => !path.startsWith('/_meta/') && !path.startsWith('/_upstream_config/')
		)
	).toEqual([]);
	const recovered = await get(hash);
	expect(await narInfoSignatureValid(await recovered.text(), publicKey)).toBe(true);
	expect(entries.has(route(hash))).toBe(true);
});

it('rechecks visibility even when a public-to-private purge was missed', async () => {
	const hash = freshHash();
	hold(hash);
	const { get, entries } = edge();
	expect((await get(hash)).status).toBe(200);
	fixture.sqlite.exec('UPDATE cache SET is_public = 0 WHERE id = 1');
	invalidateCacheRow();
	expect(entries.has(route(hash))).toBe(true);
	const response = await get(hash);
	expect(response.status).toBe(404);
	expect(await response.text()).not.toContain('StorePath:');
});

it('never lets a recreated cache inherit a cached selection', async () => {
	const hash = freshHash();
	hold(hash);
	const { get } = edge();
	expect((await get(hash)).status).toBe(200);
	fixture.sqlite.exec(
		"DELETE FROM object; UPDATE cache SET name = 'old', deleted_at = datetime('now'); INSERT INTO cache (id,name,keypair,is_public,compression,created_at) VALUES (2,'test','',1,'zstd',datetime('now'))"
	);
	hold(hash, 2, 'new');
	invalidateCacheRow();
	const response = await get(hash);
	expect(response.status).toBe(200);
	expect(await response.text()).toContain(`StorePath: /nix/store/${hash}-new`);
});

it('uses existing priority purges to select a different public holder', async () => {
	const hash = freshHash();
	hold(hash);
	fixture.sqlite.exec(
		"INSERT INTO cache (id,name,keypair,is_public,priority,compression,created_at) VALUES (2,'other','',1,50,'zstd',datetime('now'))"
	);
	hold(hash, 2, 'other');
	const { get, ctx, entries } = edge();
	expect(await (await get(hash)).text()).toContain(`${hash}-test`);
	await configureCache(env, 'other', { priority: 10 }, { ctx });
	expect(entries.has(route(hash))).toBe(false);
	expect(await (await get(hash)).text()).toContain(`${hash}-other`);
});

it('serves proxy-signed upstream narinfo in one warm loopback with an absolute URL', async () => {
	const hash = freshHash();
	const remote = await upstream(hash);
	const { get, fetch } = edge();
	const text = await (await get(hash)).text();
	expect(text).toContain('URL: https://upstream.test/cache/nar/');
	expect(await narInfoSignatureValid(text, extractPublicKey(remote.key))).toBe(true);
	expect(await narInfoSignatureValid(text, extractPublicKey(await getProxyKeypair(env)))).toBe(
		true
	);
	const prepare = vi.spyOn(fixture.db, 'prepare');
	expect(await (await get(hash)).text()).toBe(text);
	expect(prepare).not.toHaveBeenCalled();
	expect(fetch).toHaveBeenCalledTimes(4);
	expect(remote.fetch).toHaveBeenCalledOnce();
});

it('bypasses upstream-only signatures cached by an older deployment in both cache layers', async () => {
	const hash = freshHash();
	const remote = await upstream(hash);
	const { get, entries } = edge();
	const headers = new Headers({ 'Cache-Control': 'public, max-age=3600' });
	entries.set(`/_anonymous_narinfo_v1/${hash}`, {
		text: JSON.stringify({
			rows: [],
			winnerId: null,
			status: 200,
			responseFilledAt: Date.now(),
			headers: [...headers.entries()],
			text: remote.text
		}),
		headers,
		storedAt: Date.now()
	});
	entries.set(`/_proxy_upstream/${hash}.narinfo?policy=2`, {
		text: remote.text,
		headers,
		storedAt: Date.now()
	});
	const response = await get(hash);
	expect(response.status).toBe(200);
	expect(
		await narInfoSignatureValid(await response.text(), extractPublicKey(await getProxyKeypair(env)))
	).toBe(true);
	expect(remote.fetch).toHaveBeenCalledOnce();
});

it.each(['anonymous', 'authenticated'] as const)(
	'signs oversized persist-mode upstream paths with the proxy key for %s reads',
	async (caller) => {
		const hash = freshHash();
		const remote = await upstream(hash, 'persist', PERSIST_MAX_NAR_BYTES + 1);
		const publicKey = extractPublicKey(await getProxyKeypair(env));
		const token = await mintAtticToken(env.JWT_HS256_SECRET_BASE64!, 'reader', { test: { r: 1 } });
		const headers = caller === 'authenticated' ? { Authorization: `Bearer ${token}` } : undefined;
		const { get, tasks } = edge();
		for (let i = 0; i < 2; i++) {
			const response = await get(hash, headers);
			expect(response.status).toBe(200);
			const text = await response.text();
			expect(await narInfoSignatureValid(text, publicKey)).toBe(true);
			expect(await narInfoSignatureValid(text, extractPublicKey(remote.key))).toBe(true);
		}
		await Promise.all(tasks);
		expect(remote.fetch).toHaveBeenCalledOnce();
	}
);

it.each(['key lookup', 'signing'] as const)(
	'retries upstream proxy signing without caching a foreign-signature fallback after %s failure',
	async (failure) => {
		const hash = freshHash();
		await upstream(hash);
		const publicKey = extractPublicKey(await getProxyKeypair(env));
		const error = new Error('temporary signing failure');
		if (failure === 'key lookup') vi.spyOn(proxy, 'getProxyKeypair').mockRejectedValueOnce(error);
		else vi.spyOn(signing, 'signMessage').mockRejectedValueOnce(error);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { get, entries } = edge();
		const failed = await get(hash);
		expect(failed.status).toBe(503);
		expect(failed.headers.get('Cache-Control')).toContain('no-store');
		expect(
			[...entries.keys()].filter(
				(path) => !path.startsWith('/_meta/') && !path.startsWith('/_upstream_config/')
			)
		).toEqual([]);
		const recovered = await get(hash);
		expect(recovered.status).toBe(200);
		expect(await narInfoSignatureValid(await recovered.text(), publicKey)).toBe(true);
		expect(entries.has(route(hash))).toBe(true);
	}
);

it('does not proxy-sign upstream metadata that fails the registered signature check', async () => {
	const hash = freshHash();
	const remote = await upstream(hash);
	remote.fetch.mockImplementation(
		async () => new Response(remote.text.replace('NarSize: 100', 'NarSize: 101'))
	);
	const sign = vi.spyOn(signing, 'signMessage');
	const { get, tasks } = edge();
	const response = await get(hash);
	expect(response.status).toBe(404);
	expect(await response.text()).not.toContain('Sig:');
	expect(sign).not.toHaveBeenCalled();
	await Promise.all(tasks);
});

it('keeps pull-through on the gateway context and strips its internal markers', async () => {
	const hash = freshHash();
	const remote = await upstream(hash, 'persist');
	const { get, tasks } = edge();
	for (let i = 0; i < 2; i++) {
		const response = await get(hash);
		expect(response.status).toBe(200);
		for (const header of [
			'X-Nimbus-Persist-Cache',
			'X-Nimbus-Persist-Upstream',
			'X-Nimbus-Via-Upstream'
		])
			expect(response.headers.has(header)).toBe(false);
	}
	await Promise.all(tasks);
	expect(persistUpstreamPath).toHaveBeenCalledTimes(2);
	expect(vi.mocked(persistUpstreamPath).mock.calls[0][4]).toContain(
		'URL: https://upstream.test/cache/nar/'
	);
	expect(
		await narInfoSignatureValid(
			vi.mocked(persistUpstreamPath).mock.calls[0][4],
			extractPublicKey(remote.key)
		)
	).toBe(true);
});

it('reuses a fresh upstream body when five-minute candidate metadata refills', async () => {
	const hash = freshHash();
	const remote = await upstream(hash);
	const { get, entries } = edge();
	expect((await get(hash)).status).toBe(200);
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(Date.now() + 301_000);
		entries.delete(route(hash));
		const response = await get(hash);
		expect(response.status).toBe(200);
		expect(response.headers.get('Age')).toBe('301');
		expect(remote.fetch).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});

it('evicts upstream selections when an upload lands, using existing tags', async () => {
	const hash = freshHash();
	await upstream(hash);
	const { get, ctx, entries, tasks } = edge();
	expect(await (await get(hash)).text()).toContain(`${hash}-upstream`);
	hold(hash);
	await invalidateAfterUpload(ctx, (await db.findCache(fixture.db, 'test'))!, hash, 'b'.repeat(64));
	await Promise.all(tasks);
	expect(entries.has(route(hash))).toBe(false);
	expect(await (await get(hash)).text()).toContain(`${hash}-test`);
});

it('confirms a forty-five-second-old empty hit even while its five-minute TTL is fresh', async () => {
	const hash = freshHash();
	const { get, entries } = edge();
	expect((await get(hash)).status).toBe(404);
	// Root absence is separately memoized; advance past that window first.
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(Date.now() + 61_000);
		entries.get(route(hash))!.headers.set('X-Nimbus-Filled-At', String(Date.now() - 45_000));
		hold(hash);
		const response = await get(hash);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`${hash}-test`);
	} finally {
		vi.useRealTimers();
	}
});

it('does not cache upstream uncertainty or remember it as absence', async () => {
	const hash = freshHash();
	const remote = await upstream(hash);
	remote.fetch.mockImplementationOnce(async () => new Response(null, { status: 503 }));
	const { get, entries } = edge();
	expect((await get(hash)).status).toBe(503);
	expect(entries.has(route(hash))).toBe(false);
	expect((await get(hash)).status).toBe(200);
});

it('keeps successful upstream envelopes fresh across repeated closure walks without D1 reads', async () => {
	const hash = freshHash();
	await upstream(hash);
	const { get, entries } = edge();
	expect((await get(hash)).status).toBe(200);
	expect(entries.get(route(hash))!.headers.get('Cache-Control')).toContain('max-age=3600');
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(Date.now() + 10 * 60_000);
		const prepare = vi.spyOn(fixture.db, 'prepare');
		expect((await get(hash)).status).toBe(200);
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

it('caps successful envelope freshness at the upstream TTL', async () => {
	const hash = freshHash();
	await upstream(hash);
	fixture.sqlite.exec('UPDATE upstream SET ttl = 120');
	const { get, entries } = edge();
	expect((await get(hash)).status).toBe(200);
	expect(entries.get(route(hash))!.headers.get('Cache-Control')).toContain('max-age=120,');
});

it('keeps a genuinely absent envelope on the five-minute negative TTL', async () => {
	const hash = freshHash();
	const { get, entries } = edge();
	expect((await get(hash)).status).toBe(404);
	expect(entries.get(route(hash))!.headers.get('Cache-Control')).toContain('max-age=300,');
});

it('confirms old empty membership before an expired upstream hit can become a final miss', async () => {
	const hash = freshHash();
	const remote = await upstream(hash);
	const { get, entries } = edge();
	expect((await get(hash)).status).toBe(200);
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(Date.now() + 2 * 24 * 60 * 60 * 1000);
		clearUpstreamsMemo();
		for (const path of entries.keys())
			if (path.startsWith('/_proxy_upstream/')) entries.delete(path);
		remote.fetch.mockImplementation(async () => new Response(null, { status: 404 }));
		// Simulate an upload whose purge has not reached the envelope's colo.
		hold(hash);
		const response = await get(hash);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(`${hash}-test`);
	} finally {
		vi.useRealTimers();
	}
});

it.each(['authenticated', 'anonymous'] as const)(
	'shares one local body key between authenticated and anonymous reads (%s first)',
	async (first) => {
		const hash = freshHash();
		hold(hash);
		const token = await mintAtticToken(env.JWT_HS256_SECRET_BASE64!, 'reader', { test: { r: 1 } });
		const { get, entries, fetch } = edge();
		const prepare = vi.spyOn(fixture.db, 'prepare');
		const headers = { Authorization: `Bearer ${token}` };
		expect((await get(hash, first === 'authenticated' ? headers : undefined)).status).toBe(200);
		expect((await get(hash, first === 'anonymous' ? headers : undefined)).status).toBe(200);
		const bodyKeys = [...entries.keys()].filter((key) => key.startsWith('/_proxy/test/'));
		expect(bodyKeys).toHaveLength(1);
		expect(bodyKeys[0]).toContain('cache-id=1');
		const bodyRequests = fetch.mock.calls
			.map(([request]) => request.url)
			.filter((url) => new URL(url).pathname.startsWith('/_proxy/test/'));
		expect(bodyRequests).toHaveLength(2);
		expect(bodyRequests[0]).toBe(bodyRequests[1]);
		const bodyReads = () =>
			prepare.mock.calls.filter(
				([sql]) => sql.includes('WHERE c.name = ?1') && sql.includes('o.store_path_hash = ?2')
			);
		expect(bodyReads()).toHaveLength(1);
		// Refilling the envelope reuses that same body without another object read.
		entries.delete(route(hash));
		expect((await get(hash)).status).toBe(200);
		expect(bodyReads()).toHaveLength(1);
	}
);

it('retains authenticated private-cache routing and strips authorization at the store', async () => {
	const hash = freshHash();
	fixture.sqlite.exec('UPDATE cache SET is_public = 0');
	hold(hash);
	const token = await mintAtticToken(env.JWT_HS256_SECRET_BASE64!, 'reader', { test: { r: 1 } });
	const { get, fetch } = edge();
	expect((await get(hash, { Authorization: `Bearer ${token}` })).status).toBe(200);
	expect(fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
		`/_meta/path/${hash}`,
		`/_proxy/test/${hash}.narinfo`
	]);
	for (const [request] of fetch.mock.calls)
		expect(request.headers.has('Authorization')).toBe(false);
});

it('reuses week-old metadata while refreshing a narinfo past its upstream lifetime', async () => {
	const hash = freshHash();
	const remote = await upstream(hash);
	const { get, fetch, entries } = edge();
	expect((await get(hash)).status).toBe(200);
	expect(entries.get(route(hash))!.headers.get('Cache-Control')).toBe(
		'public, max-age=3600, stale-while-revalidate=604800, stale-if-error=0'
	);
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(Date.now() + 6 * 24 * 60 * 60 * 1000);
		clearUpstreamsMemo();
		for (const path of entries.keys())
			if (path.startsWith('/_proxy_upstream/')) entries.delete(path);
		const prepare = vi.spyOn(fixture.db, 'prepare');
		expect((await get(hash)).status).toBe(200);
		expect(fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
			route(hash),
			`/_proxy_upstream/${hash}.narinfo`,
			'/_upstream_config/v1',
			route(hash),
			`/_proxy_upstream/${hash}.narinfo`,
			'/_upstream_config/v1'
		]);
		expect(
			prepare.mock.calls.filter(([sql]) => sql.includes('o.store_path_hash = ?1'))
		).toHaveLength(0);
		expect(remote.fetch).toHaveBeenCalledTimes(2);
	} finally {
		vi.useRealTimers();
	}
});

it('keeps the anonymous internal route inaccessible through the public gateway', async () => {
	const hash = freshHash();
	hold(hash);
	const { ctx } = edge();
	expect(
		(await handleCacheApi(new Request(`${env.CACHE_BASE_URL}${route(hash)}`), env, ctx)).status
	).toBeGreaterThanOrEqual(400);
});

it('keeps the configuration snapshot inaccessible through the public gateway', async () => {
	const { ctx } = edge();
	expect(
		(await handleCacheApi(new Request(`${env.CACHE_BASE_URL}/_upstream_config/v1`), env, ctx))
			.status
	).toBe(404);
});

it('recovers a combined transport failure without repeating nested cache loopbacks', async () => {
	const hash = freshHash();
	hold(hash);
	const { get, fetch } = edge();
	fetch.mockRejectedValueOnce(new Error('loopback reset'));
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	expect((await get(hash)).status).toBe(200);
	expect(fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([route(hash)]);
});

it('produces a fresh cacheable envelope on refill even when /_meta has a stale entry', async () => {
	const hash = freshHash();
	hold(hash);
	const { get, entries, fetch } = edge();
	expect((await get(hash)).status).toBe(200);
	const staleAt = Date.now() - 3_601_000;
	entries.set(`/_meta/path/${hash}`, {
		text: JSON.stringify([{ id: 1, name: 'test', is_public: 1, priority: 40 }]),
		storedAt: staleAt,
		headers: new Headers({
			'Cache-Control': 'public, max-age=3600, stale-while-revalidate=604800',
			'X-Nimbus-Filled-At': String(staleAt)
		})
	});
	entries.delete(route(hash));
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(Date.now() + 3_601_000);
		const response = await get(hash);
		expect(response.status).toBe(200);
		expect(entries.has(route(hash))).toBe(true);
		expect(entries.get(route(hash))!.headers.get('Cache-Control')).toContain('max-age=3600,');
		expect(
			fetch.mock.calls.filter(([request]) => new URL(request.url).pathname.startsWith('/_meta/'))
		).toHaveLength(0);
	} finally {
		vi.useRealTimers();
	}
});

it('hides a now-private object and picks up a new upload on envelope refill', async () => {
	const hash = freshHash();
	hold(hash);
	const { get, entries } = edge();
	expect((await get(hash)).status).toBe(200);
	entries.delete(route(hash));
	fixture.sqlite.exec('UPDATE cache SET is_public = 0 WHERE id = 1');
	invalidateCacheRow();
	expect((await get(hash)).status).toBe(404);
	entries.delete(route(hash));
	fixture.sqlite.exec('UPDATE cache SET is_public = 1 WHERE id = 1');
	invalidateCacheRow();
	const response = await get(hash);
	expect(response.status).toBe(200);
	expect(await response.text()).toContain(`/nix/store/${hash}-test`);
	expect(entries.has(route(hash))).toBe(true);
});

it('recovers an inner metadata body failure without caching an error envelope', async () => {
	const hash = freshHash();
	hold(hash);
	const { get, fetch, entries } = edge();
	const serve = fetch.getMockImplementation()!;
	let failed = false;
	fetch.mockImplementation(async (request) => {
		if (!failed && new URL(request.url).pathname.startsWith('/_proxy/')) {
			failed = true;
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.error(new Error('body reset'));
					}
				})
			);
		}
		return serve(request);
	});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	const response = await get(hash);
	expect(response.status).toBe(200);
	expect(
		await narInfoSignatureValid(await response.text(), extractPublicKey(await getProxyKeypair(env)))
	).toBe(true);
	expect(entries.get(route(hash))!.text).not.toContain('body reset');
});

it('does not charge direct candidate reads after envelope admission', async () => {
	let charges = 0;
	const limit = vi.fn(async () => ({ success: ++charges === 1 }));
	const admittedEnv = { ...env, BACKEND_READ_LIMITER: { limit } } as unknown as App.Platform['env'];
	await chargeBackendRead(admittedEnv, internalRequest(admittedEnv, '/envelope', '192.0.2.1'));
	const hash = freshHash();
	expect((await readFreshCandidates(admittedEnv, 'path', hash)).rows).toEqual([]);
	expect(limit).toHaveBeenCalledOnce();
});

it('does not load a proxy signing key for a confirmed upstream miss', async () => {
	const hash = freshHash();
	await upstream(hash);
	vi.mocked(globalThis.fetch).mockResolvedValue(new Response(null, { status: 404 }));
	const key = vi.spyOn(proxy, 'getProxyKeypair');
	const { get } = edge();
	expect((await get(hash)).status).toBe(404);
	expect(key).not.toHaveBeenCalled();
});

it('coalesces overlapping membership fills, preserves their stamp, and reloads after completion', async () => {
	vi.useFakeTimers();
	try {
		let resolve!: (rows: db.LiveCacheRow[]) => void;
		const pending = new Promise<db.LiveCacheRow[]>((done) => (resolve = done));
		const read = vi.spyOn(db, 'cachesWithStorePathHash').mockReturnValueOnce(pending);
		const hash = freshHash();
		const request = internalRequest(env, `/_meta/path/${hash}`);
		const first = serveCandidates(request, env, 'path', hash);
		const second = serveCandidates(request, env, 'path', hash);
		await vi.advanceTimersByTimeAsync(3_500);
		expect(read).toHaveBeenCalledOnce();
		resolve([]);
		const response = await first;
		await vi.advanceTimersByTimeAsync(100);
		const shared = await second;
		expect(shared.headers.get('X-Nimbus-Filled-At')).toBe(
			response.headers.get('X-Nimbus-Filled-At')
		);
		expect(await shared.json()).toEqual([]);
		hold(hash);
		expect(await (await serveCandidates(request, env, 'path', hash)).json()).toMatchObject([
			{ id: 1 }
		]);
		expect(read).toHaveBeenCalledTimes(2);
	} finally {
		vi.useRealTimers();
	}
});

it('recovers membership at the loopback deadline without joining an abandoned candidate fill', async () => {
	vi.useFakeTimers();
	try {
		const hash = freshHash();
		const request = internalRequest(env, `/_meta/path/${hash}`);
		const read = vi
			.spyOn(db, 'cachesWithStorePathHash')
			.mockReturnValueOnce(new Promise<db.LiveCacheRow[]>(() => {}));
		// The old invocation never reaches finally and never settles this fill.
		void serveCandidates(request, env, 'path', hash);
		await vi.advanceTimersByTimeAsync(1);
		expect(read).toHaveBeenCalledOnce();
		hold(hash);
		const ctx = {
			exports: { CachedStore: { fetch: () => new Promise<Response>(() => {}) } }
		} as unknown as ExecutionContext;
		const received = vi.fn();
		const result = readStoreMetadata(
			ctx,
			request,
			() => serveCandidates(request, env, 'path', hash),
			(response) => response.json()
		).then(received);
		await vi.advanceTimersByTimeAsync(STORE_HEADER_TIMEOUT_MS);
		expect(received).toHaveBeenCalledWith(
			expect.objectContaining({ value: [expect.objectContaining({ id: 1 })] })
		);
		expect(read).toHaveBeenCalledTimes(2);
		await result;
	} finally {
		vi.useRealTimers();
	}
});

it('takes over abandoned membership before the metadata deadline', async () => {
	vi.useFakeTimers();
	try {
		const hash = freshHash();
		const request = internalRequest(env, `/_meta/path/${hash}`);
		const read = vi.spyOn(db, 'cachesWithStorePathHash').mockReturnValueOnce(new Promise(() => {}));
		void serveCandidates(request, env, 'path', hash);
		await vi.advanceTimersByTimeAsync(1);
		vi.clearAllTimers(); // Simulate cancellation of the leader timers.
		const received = vi.fn();
		const follower = serveCandidates(request, env, 'path', hash).then(received);
		await vi.advanceTimersByTimeAsync(2200);
		expect(read).toHaveBeenCalledTimes(2);
		expect(received).toHaveBeenCalledOnce();
		await follower;
	} finally {
		vi.useRealTimers();
	}
});

it('batches distinct admitted path fills and keeps membership separate across the 32-key limit', async () => {
	vi.useFakeTimers();
	try {
		const { ctx } = edge();
		const hashes = Array.from({ length: 34 }, () => freshHash());
		hold(hashes[1]);
		hold(hashes[33]);
		const query = vi.spyOn(db, 'cachesWithStorePathHashes');
		const fills = Promise.all(hashes.map((hash) => readFreshCandidates(env, 'path', hash, ctx)));
		await vi.advanceTimersByTimeAsync(50);
		const results = await fills;
		expect(query.mock.calls.map(([, keys]) => keys.length)).toEqual([32, 2]);
		for (const [i, result] of results.entries()) {
			expect(result.rows).toEqual(
				i === 1 || i === 33 ? await db.cachesWithStorePathHash(env.ATTIC_DB, hashes[i]) : []
			);
		}
	} finally {
		vi.useRealTimers();
	}
});

it('shares a batch failure and lets subsequent reads recover', async () => {
	const { ctx } = edge();
	const keys = [freshHash(), freshHash()];
	vi.spyOn(db, 'cachesWithStorePathHashes').mockRejectedValueOnce(new Error('bad query'));
	const read = () => keys.map((key) => readFreshCandidates(env, 'path', key, ctx));
	const failed = await Promise.allSettled(read());
	expect(failed.map((x) => x.status)).toEqual(['rejected', 'rejected']);
	expect(await Promise.all(read())).toHaveLength(2);
});

// Give each simulated burst independent D1 pressure and hedge state.
async function batchFixture() {
	vi.resetModules();
	const db = await import('./db');
	const { batchCandidates } = await import('./candidate-batch');
	const { readFreshCandidates, invalidateCandidates } = await import('./metadata');
	return { db, batchCandidates, readFreshCandidates, invalidateCandidates };
}

it('rescues stalled batch followers with a single shared query', async () => {
	vi.useFakeTimers();
	try {
		const { ctx } = edge();
		const { db, readFreshCandidates } = await batchFixture();
		const keys = [freshHash(), freshHash(), freshHash(), freshHash()];
		hold(keys[1]);
		const stalled = new Promise<Map<string, db.LiveCacheRow[]>>((resolve) =>
			setTimeout(() => resolve(new Map()), 2700)
		);
		const query = vi
			.spyOn(db, 'cachesWithStorePathHashes')
			.mockReturnValueOnce(stalled)
			.mockReturnValueOnce(stalled);
		const readers = keys.map((key) => readFreshCandidates(env, 'path', key, ctx));
		await vi.advanceTimersByTimeAsync(2600);
		expect((await Promise.all(readers)).map((x) => x.rows.length)).toEqual([0, 1, 0, 0]);
		expect(query).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(200);
	} finally {
		vi.useRealTimers();
	}
});

it('keeps a replacement fill separate when a queued key is invalidated', async () => {
	vi.useFakeTimers();
	try {
		const { ctx } = edge();
		const { db, readFreshCandidates, invalidateCandidates } = await batchFixture();
		const a = freshHash(),
			b = freshHash();
		const read = (key: string) => readFreshCandidates(env, 'path', key, ctx);
		const original = [read(a), read(b)];
		await vi.advanceTimersByTimeAsync(0);
		invalidateCandidates('path', a);
		const single = vi.spyOn(db, 'cachesWithStorePathHash');
		const replacement = read(a);
		await vi.advanceTimersByTimeAsync(30);
		await Promise.all([...original, replacement]);
		expect(single).toHaveBeenCalledWith(expect.anything(), a);
	} finally {
		vi.useRealTimers();
	}
});

it('lets the next caller dispatch if the first caller disappears before wakeup', async () => {
	vi.useFakeTimers();
	try {
		const { ctx } = edge();
		const { db, batchCandidates } = await batchFixture();
		const first = freshHash(),
			second = freshHash();
		const query = vi.spyOn(db, 'cachesWithStorePathHashes');
		void batchCandidates(env.ATTIC_DB, first, ctx);
		vi.clearAllTimers();
		const result = batchCandidates(env.ATTIC_DB, second, ctx);
		await vi.advanceTimersByTimeAsync(30);
		expect(await result).toEqual([]);
		expect(query).toHaveBeenCalledWith(expect.anything(), [first, second]);
	} finally {
		vi.useRealTimers();
	}
});

it('waits for original success after a failed rescue and reports a single outcome', async () => {
	vi.useFakeTimers();
	try {
		const { ctx } = edge();
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const { db, batchCandidates } = await batchFixture();
		const delayed = () =>
			new Promise<Map<string, db.LiveCacheRow[]>>((resolve) =>
				setTimeout(() => resolve(new Map()), 2400)
			);
		vi.spyOn(db, 'cachesWithStorePathHashes')
			.mockImplementationOnce(delayed)
			.mockImplementationOnce(delayed)
			.mockRejectedValueOnce(new Error('rescue failed'));
		const results = Promise.all(
			[freshHash(), freshHash()].map((key) => batchCandidates(env.ATTIC_DB, key, ctx))
		);
		await vi.advanceTimersByTimeAsync(3100);
		expect(await results).toEqual([[], []]);
		const events = log.mock.calls
			.map(([msg]) => JSON.parse(msg))
			.filter((x) => x.event === 'nimbus.candidate_batch');
		expect(events).toMatchObject([{ ok: true, source: 'original', readRetries: 1 }]);
	} finally {
		vi.useRealTimers();
	}
});

it('closes the retry budget for late failures after a rescue win', async () => {
	vi.useFakeTimers();
	try {
		const { ctx } = edge();
		const { db, batchCandidates } = await batchFixture();
		const attempt = vi.fn(async () => {
			await new Promise((resolve) => setTimeout(resolve, 2500));
			throw new Error('Network connection lost');
		});
		const delayed = () => db.withD1Retry(attempt);
		vi.spyOn(db, 'cachesWithStorePathHashes')
			.mockImplementationOnce(delayed)
			.mockImplementationOnce(delayed)
			.mockResolvedValue(new Map());
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const results = Promise.all(
			[freshHash(), freshHash()].map((key) => batchCandidates(env.ATTIC_DB, key, ctx))
		);
		await vi.advanceTimersByTimeAsync(5000);
		expect(await results).toEqual([[], []]);
		expect(attempt).toHaveBeenCalledTimes(2);
		const events = log.mock.calls
			.map(([msg]) => JSON.parse(msg))
			.filter((x) => x.event === 'nimbus.candidate_batch');
		expect(events).toMatchObject([{ ok: true, source: 'rescue', readRetries: 1 }]);
	} finally {
		vi.useRealTimers();
	}
});

it('does not rescue through a D1 resource window', async () => {
	vi.useFakeTimers();
	try {
		const { ctx } = edge();
		const { db, batchCandidates } = await batchFixture();
		const attempt = vi
			.fn()
			.mockRejectedValueOnce(new Error('too many resources consumed within a 10 second window'))
			.mockResolvedValue(new Map());
		const query = vi
			.spyOn(db, 'cachesWithStorePathHashes')
			.mockImplementation(() => db.withD1Retry(attempt));
		const results = Promise.all(
			[freshHash(), freshHash()].map((key) => batchCandidates(env.ATTIC_DB, key, ctx))
		);
		await vi.advanceTimersByTimeAsync(2999);
		expect(attempt).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(500);
		expect(await results).toEqual([[], []]);
		expect(query).toHaveBeenCalledTimes(1);
		expect(attempt).toHaveBeenCalledTimes(2);
	} finally {
		vi.useRealTimers();
	}
});

it.each(['original', 'rescue', 'timeout'])(
	'preserves the %s outcome at the batch deadline',
	async (source) => {
		vi.useFakeTimers();
		try {
			const { db, batchCandidates } = await batchFixture();
			const { ctx } = edge();
			const log = vi.spyOn(console, 'log').mockImplementation(() => {});
			vi.spyOn(Math, 'random').mockReturnValue(0.01);
			const hung = new Promise<Map<string, db.LiveCacheRow[]>>(() => {});
			const failure = new Error('too many resources consumed within a 10 second window');
			const attempt = vi.fn().mockRejectedValue(failure);
			const query = vi.spyOn(db, 'cachesWithStorePathHashes');
			const original = () =>
				new Promise<Map<string, db.LiveCacheRow[]>>((_, reject) =>
					setTimeout(() => reject(failure), 2500)
				);
			query
				.mockImplementationOnce(source === 'original' ? original : () => hung)
				.mockImplementationOnce(source === 'original' ? original : () => hung)
				.mockImplementationOnce(source === 'rescue' ? () => db.withD1Retry(attempt) : () => hung);
			const results = Promise.allSettled(
				[freshHash(), freshHash()].map((key) => batchCandidates(env.ATTIC_DB, key, ctx))
			);
			await vi.advanceTimersByTimeAsync(6100);
			expect(query).toHaveBeenCalledTimes(3);
			expect(attempt).toHaveBeenCalledTimes(source === 'rescue' ? 1 : 0);
			for (const result of await results) {
				expect(result).toMatchObject({
					status: 'rejected',
					reason: { message: source === 'timeout' ? 'Candidate lookup timed out' : failure.message }
				});
			}
			const events = log.mock.calls.map(([msg]) => JSON.parse(msg));
			expect(events.filter((x) => x.event === 'nimbus.candidate_batch')).toMatchObject([
				{ ok: false, source, timedOut: true }
			]);
			expect(events.filter((x) => x.event === 'nimbus.candidate_batch_follower')).toMatchObject([
				{ pickupMs: expect.any(Number) }
			]);
		} finally {
			vi.useRealTimers();
		}
	}
);

it('shares only live visibility across cold gateways without extending its deadline', async () => {
	vi.useFakeTimers();
	try {
		const { ctx, entries, fetch } = edge();
		const key = freshHash();
		const req = new Request(env.CACHE_BASE_URL + '/' + key + '.narinfo');
		const read = async () =>
			(
				await resolveCandidates(
					env,
					ctx,
					req,
					'path',
					key,
					[{ id: 1, name: 'test', priority: 40, is_public: 1 }],
					new Headers({ 'CF-Cache-Status': 'HIT' })
				)
			).rows;
		expect(await read()).toMatchObject([{ is_public: 1 }]);
		const cached = entries.get('/_visibility/1')!;
		expect(JSON.parse(cached.text)).toEqual({
			id: 1,
			name: 'test',
			is_public: 1,
			filledAt: Date.now()
		});
		expect(cached.headers.get('Cache-Tag')).toContain('candidates');
		expect(cached.headers.get('Cache-Control')).toContain('must-revalidate');
		vi.advanceTimersByTime(19000);
		invalidateCacheRow();
		const sql = vi.spyOn(fixture.db, 'prepare');
		expect(await read()).toMatchObject([{ is_public: 1 }]);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(sql).not.toHaveBeenCalled();
		fixture.sqlite.exec('UPDATE cache SET is_public=0 WHERE id=1');
		vi.advanceTimersByTime(10999);
		expect(await read()).toMatchObject([{ is_public: 1 }]);
		expect(sql).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(await read()).toMatchObject([{ is_public: 0 }]);
		expect(sql).toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

it('bypasses an unpurged visibility entry on a local config change and never exposes the route', async () => {
	const { ctx, get } = edge();
	const hash = freshHash();
	hold(hash);
	await get(hash);
	invalidateCacheRow();
	expect((await get(hash)).status).toBe(200);
	fixture.sqlite.exec('UPDATE cache SET is_public=0 WHERE id=1');
	invalidateCacheRow('test');
	expect((await get(hash)).status).toBe(404);
	const direct = await handleCacheApi(new Request(env.CACHE_BASE_URL + '/_visibility/1'), env, ctx);
	expect(direct.status).toBe(404);
});

it('adapts the collection window to arrivals and resets after idle', async () => {
	vi.useFakeTimers();
	try {
		const { batchCandidates } = await batchFixture();
		const { ctx } = edge();
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(Math, 'random').mockReturnValue(0.01);
		const read = () => batchCandidates(env.ATTIC_DB, freshHash(), ctx);
		const idle = read();
		await vi.advanceTimersByTimeAsync(1);
		await idle;
		const burst = Promise.all([read(), read()]);
		await vi.advanceTimersByTimeAsync(6);
		await burst;
		const hot = read();
		await vi.advanceTimersByTimeAsync(30);
		await hot;
		const cooled = read();
		await vi.advanceTimersByTimeAsync(1);
		await cooled;
		expect(
			log.mock.calls
				.map(([msg]) => JSON.parse(msg))
				.filter((e) => e.event === 'nimbus.candidate_batch')
				.map((e) => [e.windowMs, e.size])
		).toEqual([
			[1, 1],
			[3, 2],
			[5, 1],
			[1, 1]
		]);
	} finally {
		vi.useRealTimers();
	}
});

it.each(['future', 'wrong-id', 'missing-stamp', 'deleted'])(
	'rejects an unsafe shared visibility result (%s)',
	async (mode) => {
		const { ctx, fetch } = edge();
		fixture.sqlite.exec('UPDATE cache SET is_public=0 WHERE id=1');
		const value =
			mode === 'deleted'
				? null
				: {
						name: 'test',
						id: mode === 'wrong-id' ? 2 : 1,
						is_public: 1,
						filledAt:
							mode === 'missing-stamp' ? undefined : Date.now() + (mode === 'future' ? 60000 : 0)
					};
		fetch.mockImplementation(async () => Response.json(value));
		const sql = vi.spyOn(fixture.db, 'prepare');
		const result = await resolveCandidates(
			env,
			ctx,
			new Request('https://cache.test/path.narinfo'),
			'path',
			freshHash(),
			[{ id: 1, name: 'test', priority: 40, is_public: 1 }],
			new Headers({ 'CF-Cache-Status': 'HIT' })
		);
		expect(result.rows.map((r) => r.is_public)).toEqual(mode === 'deleted' ? [] : [0]);
		expect(sql).toHaveBeenCalledTimes(mode === 'deleted' ? 0 : 1);
	}
);

it.each(['private', 'deleted'])(
	'keeps a %s holder denied through anonymous confirmation',
	async (mode) => {
		const hash = freshHash();
		hold(hash);
		const { get, entries } = edge();
		expect((await get(hash)).status).toBe(200);
		invalidateCacheRow();
		const old = await db.findCache(env.ATTIC_DB, 'test');
		const stale = vi.spyOn(db, 'findCache').mockResolvedValue(old);
		if (mode === 'private') fixture.sqlite.exec('UPDATE cache SET is_public=0 WHERE id=1');
		else {
			fixture.sqlite.exec("UPDATE cache SET deleted_at=datetime('now') WHERE id=1");
			vi.spyOn(db, 'cachesWithStorePathHash').mockResolvedValue([
				{ id: 1, name: 'test', is_public: 1, priority: 40 }
			]);
		}
		expect(entries.has(route(hash))).toBe(true);
		const response = await get(hash);
		expect(response.status).toBe(404);
		expect(await response.text()).not.toContain('StorePath:');
		expect(stale).not.toHaveBeenCalled();
	}
);

it.each(['headers', 'body'])(
	'bounds stalled visibility %s for concurrent callers without retrying the primary',
	async (stage) => {
		vi.useFakeTimers();
		try {
			const { ctx, fetch } = edge();
			const primary = vi.spyOn(db, 'primarySession');
			fetch.mockImplementation(async () =>
				stage === 'headers' ? new Promise<Response>(() => {}) : new Response(new ReadableStream())
			);
			const results = Promise.all(
				Array.from({ length: 5 }, () =>
					resolveCandidates(
						env,
						ctx,
						new Request(env.CACHE_BASE_URL + '/x.narinfo'),
						'path',
						freshHash(),
						[{ id: 1, name: 'test', priority: 40, is_public: 1 }],
						new Headers({ 'CF-Cache-Status': 'HIT' })
					)
				)
			);
			await vi.advanceTimersByTimeAsync(400);
			expect((await results).map((x) => x.rows[0].id)).toEqual([1, 1, 1, 1, 1]);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(primary).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	}
);

it('remembers deleted holders briefly and clears tombstones on invalidation', async () => {
	vi.useFakeTimers();
	try {
		const { ctx, fetch } = edge();
		fetch.mockImplementation(async () => Response.json(null));
		const read = () =>
			resolveCandidates(
				env,
				ctx,
				new Request(env.CACHE_BASE_URL + '/x.narinfo'),
				'path',
				freshHash(),
				[{ id: 1, name: 'test', priority: 40, is_public: 1 }],
				new Headers({ 'CF-Cache-Status': 'HIT' })
			);
		expect((await read()).rows).toEqual([]);
		vi.advanceTimersByTime(4999);
		expect((await read()).rows).toEqual([]);
		expect(fetch).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(1);
		await read();
		expect(fetch).toHaveBeenCalledTimes(2);
		invalidateCacheRow('test');
		expect((await read()).rows).toHaveLength(1);
	} finally {
		vi.useRealTimers();
	}
});

it('keeps denials across unrelated edits, misses and multi-holder reads', async () => {
	const { ctx } = edge();
	const row = { id: 1, name: 'test', is_public: 1, priority: 40 };
	const read = (edge: string, rows = [row]) =>
		resolveCandidates(
			env,
			ctx,
			new Request(env.CACHE_BASE_URL + '/x.narinfo'),
			'path',
			freshHash(),
			rows,
			new Headers({ 'CF-Cache-Status': edge })
		);
	const old = await db.findCache(env.ATTIC_DB, 'test');
	fixture.sqlite.exec('UPDATE cache SET is_public=0 WHERE id=1');
	expect((await read('HIT')).rows[0].is_public).toBe(0);
	invalidateCacheRow('other');
	const replica = vi
		.spyOn(db, 'findCache')
		.mockImplementation(async (_, name) => (name === 'test' ? old : null));
	expect((await read('HIT')).rows[0].is_public).toBe(0);
	expect((await read('MISS')).rows[0].is_public).toBe(0);
	expect((await read('HIT', [row, { ...row, id: 2, name: 'other' }])).rows[0].is_public).toBe(0);
	expect(replica.mock.calls.map(([, name]) => name)).toEqual(['other']);
});

it.each([0, 1])(
	'rechecks a renamed holder without recording an anonymous absence (public=%i)',
	async (isPublic) => {
		const hash = freshHash();
		hold(hash);
		const { get } = edge();
		expect((await get(hash)).status).toBe(200);
		fixture.sqlite.prepare("UPDATE cache SET name='renamed',is_public=? WHERE id=1").run(isPublic);
		invalidateCacheRow();
		expect((await get(hash)).status).toBe(isPublic ? 200 : 404);
		const token = await mintAtticToken(env.JWT_HS256_SECRET_BASE64!, 'reader', {
			renamed: { r: 1 }
		});
		expect((await get(hash, { Authorization: 'Bearer ' + token })).status).toBe(200);
	}
);
