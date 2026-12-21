// Runs the performance queries against the Analytics Engine SQL API. Needs an
// account-scoped token, so it's config-gated: without CF_ACCOUNT_ID and
// CF_ANALYTICS_TOKEN the page shows how to connect it (or, in local dev with
// OBSERVABILITY_FIXTURES=1, generated sample data).
import { dev } from '$app/env';
import { buildQueries, WINDOWS, type WindowKey } from './query';
import { summarize, type Observability, type RawResults } from './parse';
import { fixtureResults } from './fixtures';
import { AsyncMemo } from '$lib/server/cache/async-memo';
import { mapConcurrent } from '$lib/server/cache/platform';

type Env = App.Platform['env'];

const QUERY_TIMEOUT_MS = 8_000;

/**
 * How long a window's results are reused: short against the window it
 * summarizes (a 24h view two minutes stale is indistinguishable), and at
 * least as long as AE's own ingest lag. Every result is instance-wide, not
 * per viewer, so one isolate-wide entry serves every admin.
 */
const FRESH_MS: Record<WindowKey, number> = {
	'1h': 30_000,
	'24h': 120_000,
	'7d': 600_000,
	'30d': 1_800_000
};

/** An error is held briefly, so an AE outage costs seven calls per isolate per
 *  interval rather than per page load. */
const ERROR_MS = 15_000;

// Seven AE SQL calls per miss; waiters on a concurrent miss share its result
// (lease sized past QUERY_TIMEOUT_MS). Every TTL comes from the callback.
const memo = new AsyncMemo<ObservabilityResult>(
	ERROR_MS,
	Object.keys(FRESH_MS).length,
	QUERY_TIMEOUT_MS + 2_000
);

export type ObservabilityResult =
	| { status: 'ok'; data: Observability; sample: boolean }
	| { status: 'unconfigured' }
	| { status: 'error'; message: string };

export async function loadObservability(
	env: Env,
	windowKey: WindowKey
): Promise<ObservabilityResult> {
	return memo.get(
		windowKey,
		() => queryObservability(env, windowKey),
		(r) => (r.status === 'ok' ? FRESH_MS[windowKey] : ERROR_MS)
	);
}

async function queryObservability(env: Env, windowKey: WindowKey): Promise<ObservabilityResult> {
	const w = WINDOWS[windowKey];
	if (!env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN) {
		if (dev && env.OBSERVABILITY_FIXTURES === '1') {
			return { status: 'ok', data: summarize(w, fixtureResults(w)), sample: true };
		}
		return { status: 'unconfigured' };
	}

	const queries = buildQueries(w);
	const run = async (sql: string): Promise<unknown[]> => {
		const response = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`,
			{
				method: 'POST',
				headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}` },
				body: sql,
				signal: AbortSignal.timeout(QUERY_TIMEOUT_MS)
			}
		);
		if (!response.ok) {
			throw new Error(`Analytics Engine returned ${response.status}: ${await response.text()}`);
		}
		return ((await response.json()) as { data: unknown[] }).data;
	};

	const edgeCache =
		typeof caches !== 'undefined' && 'default' in caches
			? (caches as unknown as { default: Cache }).default
			: undefined;
	const cacheReq = new Request(
		`https://observability.internal/v1/${encodeURIComponent(env.CF_ACCOUNT_ID)}/${windowKey}`
	);
	if (edgeCache) {
		try {
			const hit = await edgeCache.match(cacheReq);
			if (hit?.ok) return (await hit.json()) as ObservabilityResult;
		} catch {
			/* Edge cache miss or unavailable — query AE directly. */
		}
	}

	try {
		// Cap concurrent AE fetches to Workers' 6-connection outbound pool.
		const entries = Object.entries(queries);
		const pairs = await mapConcurrent(
			entries,
			6,
			async ([key, sql]) => [key, await run(sql)] as const
		);
		const results = Object.fromEntries(pairs) as unknown as RawResults;
		const payload: ObservabilityResult = {
			status: 'ok',
			data: summarize(w, results),
			sample: false
		};
		if (edgeCache) {
			await edgeCache
				.put(
					cacheReq,
					new Response(JSON.stringify(payload), {
						headers: {
							'Content-Type': 'application/json',
							'Cache-Control': `public, max-age=${Math.floor(FRESH_MS[windowKey] / 1000)}`
						}
					})
				)
				.catch(() => {});
		}
		return payload;
	} catch (e) {
		console.warn(`observability query failed: ${e}`);
		return { status: 'error', message: e instanceof Error ? e.message : String(e) };
	}
}
