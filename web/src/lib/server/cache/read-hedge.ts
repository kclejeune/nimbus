import type { D1Database } from '@cloudflare/workers-types';
import { isTransientD1Error, primarySession, readSession } from './db';
import { sleep, withinMs, type ExecutionContext } from './platform';
import { d1HedgeDelay, isD1Overload, isResourceWindowError } from './d1-pressure';
import { d1ReadBudget, withD1ReadBudget } from './d1-read-budget';
import { settled, valueOf } from './result';

const HEDGE_AFTER_MS = 500;
const HEDGE_INTERVAL_MS = 1_000;
const FAST_HEDGE_INTERVAL_MS = 250;
const FAST_PRIMARY_MS = 100;
const HEDGE_LEASE_MS = 60_000;
const HEDGE_POLL_MS = 250;
let active: { deadline: number } | undefined;
let nextAllowed = 0;
let lastPoorAt = -Infinity;
const STREAK_MS = 30_000;
const STALL_MS = 1_750;
let cooldownUntil = 0;
const COOLDOWN_MS = 5000;

/** Why a speculative primary read must wait now, and how long to poll. */
function admissionWait(
	now: number,
	startedAt: number,
	replicaError?: unknown
): { reason: 'active' | 'rate' | 'overload' | 'cooldown'; delay: number } | null {
	if (active && active.deadline > now) return { reason: 'active', delay: HEDGE_POLL_MS };
	if (now < nextAllowed)
		return { reason: 'rate', delay: Math.min(nextAllowed - now, HEDGE_POLL_MS) };
	// Suppress speculation only. A failed replica still needs failover.
	if (replicaError === undefined && now < cooldownUntil && now - startedAt < STALL_MS)
		return {
			reason: 'cooldown',
			delay: Math.min(cooldownUntil - now, STALL_MS - (now - startedAt), HEDGE_POLL_MS)
		};
	// Overload failures also back off; connection failures still fail over.
	const overload = replicaError !== undefined && !isD1Overload(replicaError) ? 0 : d1HedgeDelay();
	if (overload > 0) return { reason: 'overload', delay: Math.min(overload, HEDGE_POLL_MS) };
	return null;
}

/** SELECT-only, replica-tolerant reads. Slow replicas get one separately
 * routed primary attempt; the first successful read wins (including empty
 * results). Primary-required confirmations never use this helper. At most
 * one hedge owns a live lease. Starts are one second apart unless a primary
 * wins within 100 ms without observed pressure: then the next start may be
 * 250 ms later. Slow, failed or losing primaries retain the one-second gap.
 * Start spacing and the overload cooldown bound extra primary work. Leases
 * expire if a request is abandoned without running its finally. No I/O
 * promise is shared across requests; the losing read stays in its own waitUntil.
 * A pending replica rechecks admission rather than forfeiting its hedge for
 * the entire request when another read briefly owns the shared budget.
 * Overload pauses speculative reads for two seconds (ten on resource exhaustion) after
 * the latest rejection. Overload-driven failover waits within the read retry
 * window; connection failures remain eligible immediately. */
export function hedgedReplicaRead<T>(
	db: D1Database,
	ctx: ExecutionContext | undefined,
	read: (session: D1Database) => Promise<T>
): Promise<T> {
	return withD1ReadBudget(() => hedgedRead(db, ctx, read));
}

async function hedgedRead<T>(
	db: D1Database,
	ctx: ExecutionContext | undefined,
	read: (session: D1Database) => Promise<T>
): Promise<T> {
	if (!ctx || typeof db.withSession !== 'function') return read(readSession(db));
	const budget = d1ReadBudget()!;
	const startedAt = Date.now();
	const replica = settled(Promise.resolve().then(() => read(readSession(db))));
	let first = await withinMs(replica, HEDGE_AFTER_MS);
	const admissionStartedAt = Date.now();
	// One log line per wait reason: admission can alternate during a burst.
	const logged = new Set<string>();
	while (true) {
		if (first?.ok) return first.value;
		if (first && (isResourceWindowError(first.error) || !isTransientD1Error(first.error, true)))
			throw first.error;
		const now = Date.now();
		if (budget.isClosed) throw new Error('Read group already completed');
		const wait = admissionWait(now, startedAt, first?.error);
		if (!wait) break;
		if (!logged.has(wait.reason)) {
			logged.add(wait.reason);
			console.log(
				JSON.stringify({ event: 'nimbus.d1_hedge_wait', reason: wait.reason, ms: now - startedAt })
			);
		}
		// A settled failure needs its own timer: polling the settled promise
		// would spin. Only overload waits; occupied primary capacity fails fast.
		if (first) {
			const remaining = budget.remainingMs;
			if (wait.reason !== 'overload' || remaining <= 0) return valueOf(first);
			await sleep(Math.min(wait.delay + Math.random() * 25, remaining));
			continue;
		}
		// Poll only this request's I/O; never await another request's primary
		// promise. Rechecking and taking the lease below have no intervening await.
		first = await withinMs(replica, wait.delay + Math.random() * 25);
	}
	const primaryStartedAt = Date.now();
	const admissionMs = primaryStartedAt - admissionStartedAt;
	const lease = { deadline: primaryStartedAt + HEDGE_LEASE_MS };
	active = lease;
	nextAllowed = primaryStartedAt + HEDGE_INTERVAL_MS;
	const reason = first ? 'error' : 'slow';
	const replicaOverloaded = !!first && !first.ok && isD1Overload(first.error);
	// Count a failed primary before releasing its lease. Its replica may
	// finish after another race has already started, or never finish.
	let recorded = false;
	function recordRace(poor: boolean) {
		if (recorded || reason !== 'slow' || nextAllowed !== primaryStartedAt + HEDGE_INTERVAL_MS)
			return;
		recorded = true;
		const now = Date.now();
		if (!poor) {
			lastPoorAt = -Infinity;
			cooldownUntil = 0;
			return;
		}
		if (now - lastPoorAt < STREAK_MS) cooldownUntil = now + COOLDOWN_MS;
		lastPoorAt = now;
	}
	let primaryMs: number | undefined;
	const primary = settled(Promise.resolve().then(() => read(primarySession(db))))
		.then((result) => {
			primaryMs = Date.now() - primaryStartedAt;
			if (!result.ok || primaryMs >= HEDGE_AFTER_MS) recordRace(true);
			return result;
		})
		.finally(() => {
			if (active === lease) active = undefined;
		});
	ctx.waitUntil(Promise.all([replica, primary]).then(() => {}));
	let winner: 'replica' | 'primary' | 'none' = 'none';
	try {
		const result = await Promise.any([
			replica.then((r) => ({ source: 'replica' as const, value: valueOf(r) })),
			primary.then((r) => ({ source: 'primary' as const, value: valueOf(r) }))
		]);
		winner = result.source;
		recordRace(winner === 'replica');
		if (
			winner === 'primary' &&
			!replicaOverloaded &&
			budget.used === 0 &&
			primaryMs !== undefined &&
			primaryMs <= FAST_PRIMARY_MS &&
			d1HedgeDelay() === 0 &&
			nextAllowed === primaryStartedAt + HEDGE_INTERVAL_MS
		)
			nextAllowed = primaryStartedAt + FAST_HEDGE_INTERVAL_MS;
		return result.value;
	} catch {
		// Preserve the replica's original error classification if both fail.
		return valueOf(await replica);
	} finally {
		console.log(
			JSON.stringify({
				event: 'nimbus.d1_hedge',
				reason,
				replicaOverloaded,
				admissionMs,
				cooldownMs: Math.max(0, cooldownUntil - Date.now()),
				hedgeAfterMs: primaryStartedAt - startedAt,
				primaryMs,
				readRetries: budget.used,
				winner,
				ms: Date.now() - startedAt
			})
		);
	}
}
