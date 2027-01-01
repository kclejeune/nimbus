import type { D1Database } from '@cloudflare/workers-types';
import { ReadRetryBudget } from './d1-read-budget';
import { d1HedgeDelay } from './d1-pressure';
import {
	readSession,
	cachesWithStorePathHash,
	cachesWithStorePathHashes,
	type LiveCacheRow
} from './db';
import { AdmissionError } from './admission';
import { withinMs, sleep, type ExecutionContext } from './platform';
import { hedgedReplicaRead } from './read-hedge';
import { settled, valueOf, type Result } from './result';

type Outcome = Result<Map<string, LiveCacheRow[]>>;
type Batch = {
	start: number;
	windowMs: number;
	hashes: string[];
	sent?: number;
	budget: ReadRetryBudget;
	originalError?: Outcome;
	rescueError?: Outcome;
	published?: number;
	sampled: boolean;
	rescuing?: boolean;
	result?: Outcome;
};
const pending = new WeakMap<D1Database, Batch>();
// One short collection tick for isolated requests. A second arrival
// within 12 ms opens a burst window, widened only after actual sharing.
const traffic = new WeakMap<D1Database, { last: number; shared: number }>();
const MAX_HASHES = 32;
const RESCUE_MS = 2200;
const MAX_WAIT_MS = 6000;

// Only a success, exhaustion of all started attempts, or the deadline
// publishes a result. Later completions cannot change it or emit a second log.
function publish(batch: Batch, result: Outcome, source: 'original' | 'rescue' | 'timeout') {
	if (batch.result) return;
	const timedOut = source === 'timeout';
	if (!result.ok) {
		if (source === 'original') batch.originalError = result;
		if (source === 'rescue') batch.rescueError = result;
		if (!timedOut && (!batch.originalError || (batch.rescuing && !batch.rescueError))) return;
		// Preserve a known failure if the other attempt never settles.
		result = batch.originalError ?? batch.rescueError ?? result;
		if (batch.originalError) source = 'original';
		else if (batch.rescueError) source = 'rescue';
	}
	batch.result = result;
	batch.budget.close();
	const now = Date.now();
	batch.published = now;
	const sent = batch.sent!;
	const ms = now - sent;
	if (ms >= 500 || !result.ok || batch.sampled)
		console.log(
			JSON.stringify({
				event: 'nimbus.candidate_batch',
				size: batch.hashes.length,
				windowMs: batch.windowMs,
				queueMs: sent - batch.start,
				ms,
				sampled: batch.sampled,
				ok: result.ok,
				source,
				timedOut,
				readRetries: batch.budget.used
			})
		);
}

/** Only fresh, already admitted path reads. The first caller to wake runs
 * the SQL. Other requests poll plain data on their own timers, never the
 * leader's I/O. Expose no completed batch to later requests. */
export async function batchCandidates(db: D1Database, hash: string, ctx: ExecutionContext) {
	const start = Date.now();
	const recent = traffic.get(db) ?? { last: -Infinity, shared: -Infinity };
	const windowMs = start - recent.shared < 25 ? 5 : start - recent.last < 12 ? 3 : 1;
	recent.last = start;
	traffic.set(db, recent);
	let batch = pending.get(db);
	if (
		!batch ||
		start - batch.start >= batch.windowMs ||
		batch.hashes.length >= MAX_HASHES ||
		batch.hashes.includes(hash)
	) {
		batch = {
			start,
			windowMs,
			hashes: [],
			budget: new ReadRetryBudget(),
			sampled: Math.random() < 0.05
		};
		pending.set(db, batch);
	}
	batch.hashes.push(hash);
	if (batch.hashes.length > 1) recent.shared = start;
	await sleep(Math.max(0, batch.start + batch.windowMs - start));
	const group = batch;
	const leader = group.sent === undefined;
	if (leader) {
		group.sent = Date.now();
		if (pending.get(db) === group) pending.delete(db);
		const hashes = group.hashes;
		const work = settled(
			group.budget.run(() =>
				hedgedReplicaRead(db, ctx, async (session) => {
					if (hashes.length === 1)
						return new Map([[hash, await cachesWithStorePathHash(session, hash)]]);
					return cachesWithStorePathHashes(session, hashes);
				})
			)
		).then((result) => publish(group, result, 'original'));
		if (hashes.length === 1) await withinMs(work, MAX_WAIT_MS);
		else {
			ctx.waitUntil(work);
			await withinMs(work, RESCUE_MS);
		}
	}
	let delay = 2;
	while (!group.result) {
		const elapsed = Date.now() - group.start;
		if (elapsed >= MAX_WAIT_MS) {
			publish(
				group,
				{ ok: false, error: new AdmissionError('Candidate lookup timed out', 2) },
				'timeout'
			);
			continue;
		}
		// A rescue is one extra replica attempt against the same budget.
		// Never start another hedge or jump ahead of D1 resource backoff.
		if (
			!group.rescuing &&
			elapsed >= RESCUE_MS &&
			d1HedgeDelay() === 0 &&
			group.budget.reserve(0)
		) {
			group.rescuing = true;
			console.log(JSON.stringify({ event: 'nimbus.candidate_batch_fallback', ms: elapsed }));
			ctx.waitUntil(
				settled(
					group.budget.run(async () => cachesWithStorePathHashes(readSession(db), group.hashes))
				).then((result) => publish(group, result, 'rescue'))
			);
		}
		await sleep(delay);
		delay = Math.min(elapsed < 100 ? 4 : 20, delay * 2);
	}
	if (!leader && group.sampled)
		console.log(
			JSON.stringify({
				event: 'nimbus.candidate_batch_follower',
				ms: Date.now() - start,
				pickupMs: Date.now() - group.published!
			})
		);
	return valueOf(group.result).get(hash) ?? [];
}
