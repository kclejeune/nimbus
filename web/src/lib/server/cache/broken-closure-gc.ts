// Opt-in nightly cleanup. A confirmation clock is independent of object age;
// old uploads are never immediately eligible when the policy is enabled.
import { dbAll, dbBatch, dbFirst, dbRun } from './db';
import { checkReferences, uncoveredReferences } from './closure-repair';
import { applyPurge, purgePlan, readPurgeUpstreams } from './closure-purge';
import type { ExecutionContext } from './platform';
import { GcDeferred, gcWorkUnit, isGcInterrupt, isGcResourceError } from './gc-pacing';

type Env = App.Platform['env'];
type State = {
	policy_days: number;
	upstream_config: string;
	after_hash: string;
	purge_after_hash: string;
	deferred_hashes: string | null;
};
const MAX_REFERENCES = 64;
const MAX_LIVE_PROBES = 200;
// Leave headroom before PURGE_CTES rejects observations at one hour.
const REFRESH_MS = 45 * 60_000;
const MAX_PLAN_QUERIES = 4;
const MAX_REMOVALS = 500;
const WALL_BUDGET_MS = 60_000;

export interface BrokenGcProgress {
	pending?: {
		config: string;
		days: number;
		queue: string[][];
		checkedAt?: number; // absent on pre-upgrade checkpoints
		plans: number;
		remaining: number;
		inFlight?: boolean;
		deferredHashes?: string[];
		stats: ReturnType<typeof emptyStats>;
	};
}
function emptyStats() {
	return {
		automatic_refs_checked: 0,
		automatic_refs_waiting: 0,
		automatic_objects_removed: 0,
		automatic_purge_deferred: 0,
		automatic_purge_pending: 0,
		automatic_purge_errors: 0
	};
}

/** One enabled cache per invocation, oldest-run first. Bounded discovery and
 * oldest-checked observations share the probe budget, so existing failures
 * cannot permanently starve unseen references. Cursors wrap across nights. */
export async function runBrokenClosureGc(
	env: Env,
	ctx?: ExecutionContext,
	scan?: {
		cacheId?: number;
		progress?: BrokenGcProgress;
		checkpoint: (cacheId: number, force?: boolean) => Promise<void>;
	}
) {
	let stats = emptyStats();
	if (scan?.progress?.pending) scan.progress.pending.inFlight = false;
	const db = env.ATTIC_DB;
	const cache = await dbFirst<{ id: number; name: string; days: number }>(
		db
			.prepare(
				`SELECT c.id,c.name,c.purge_broken_after_days AS days FROM cache c
     LEFT JOIN broken_purge_state s ON s.cache_id=c.id
     WHERE c.deleted_at IS NULL AND c.purge_broken_after_days IS NOT NULL
     AND (?1 IS NULL OR c.id=?1)
     ORDER BY COALESCE(s.last_run_at,''),c.id LIMIT 1`
			)
			.bind(scan?.cacheId ?? null)
	);
	if (!cache) return stats;
	await scan?.checkpoint(cache.id);
	const started = Date.now(),
		now = new Date(started).toISOString();
	try {
		const { config, upstreams } = await readPurgeUpstreams(db, cache.id, cache.name);
		let pending = scan?.progress?.pending;
		if (!pending || pending.config !== config || pending.days !== cache.days) {
			pending = await gcWorkUnit(db, async () => {
				await dbBatch(db, [
					db
						.prepare(
							`DELETE FROM broken_reference WHERE cache_id=?1 AND NOT EXISTS (
       SELECT 1 FROM broken_purge_state WHERE cache_id=?1 AND policy_days=?2 AND upstream_config=?3)`
						)
						.bind(cache.id, cache.days, config),
					db
						.prepare(
							`INSERT INTO broken_purge_state(cache_id,policy_days,upstream_config,last_run_at)
       SELECT ?1,?2,?3,?4 WHERE EXISTS (SELECT 1 FROM cache WHERE id=?1 AND deleted_at IS NULL AND purge_broken_after_days=?2)
       ON CONFLICT(cache_id) DO UPDATE SET
       after_hash=CASE WHEN policy_days=excluded.policy_days AND upstream_config=excluded.upstream_config THEN after_hash ELSE '' END,
       purge_after_hash=CASE WHEN policy_days=excluded.policy_days AND upstream_config=excluded.upstream_config THEN purge_after_hash ELSE '' END,
       deferred_hashes=CASE WHEN policy_days=excluded.policy_days AND upstream_config=excluded.upstream_config THEN deferred_hashes END,
       policy_days=excluded.policy_days,upstream_config=excluded.upstream_config,last_run_at=excluded.last_run_at`
						)
						.bind(cache.id, cache.days, config, now)
				]);
				const state = await dbFirst<State>(
					db.prepare('SELECT * FROM broken_purge_state WHERE cache_id=?1').bind(cache.id)
				);
				if (!state || state.policy_days !== cache.days || state.upstream_config !== config)
					return undefined;
				if (upstreams.length > MAX_LIVE_PROBES) {
					stats.automatic_purge_deferred++;
					return undefined;
				}
				const limit = Math.min(
					MAX_REFERENCES,
					Math.max(1, Math.floor(MAX_LIVE_PROBES / Math.max(1, upstreams.length)))
				);
				// Charge FIFO deferrals against rechecks, never against discovery.
				// Only freshly verified entries can become eligible again.
				const slots = Math.floor(limit / 2);
				const deferred: string[] = JSON.parse(state.deferred_hashes ?? '[]');
				const priority = deferred.slice(0, slots);
				const tracked = await dbAll<{ ref_hash: string }>(
					db
						.prepare(
							'SELECT ref_hash FROM broken_reference WHERE cache_id=?1 AND ref_hash NOT IN (SELECT value FROM json_each(?3)) ORDER BY last_checked_at,ref_hash LIMIT ?2'
						)
						.bind(cache.id, slots - priority.length, JSON.stringify(priority))
				);
				let page;
				while (true) {
					page = await gcWorkUnit(db, async () => {
						const page = await uncoveredReferences(
							db,
							cache.id,
							upstreams,
							state.after_hash,
							Math.ceil(limit / 2)
						);
						if (!page.references.length && page.next_cursor) {
							await dbRun(
								db
									.prepare(
										'UPDATE broken_purge_state SET after_hash=?2 WHERE cache_id=?1 AND policy_days=?3 AND upstream_config=?4'
									)
									.bind(cache.id, page.next_cursor, cache.days, config)
							);
							state.after_hash = page.next_cursor;
						}
						return page;
					});
					if (page.references.length || !page.next_cursor) break;
					await scan?.checkpoint(cache.id);
				}
				const hashes = [
					...new Set([
						...priority,
						...tracked.results.map((r) => r.ref_hash),
						...page.references.map((r) => r.hash)
					])
				];
				// Freshly verify cached misses. Positive or unknown results reset the
				// clock; neither is evidence authorizing destructive maintenance.
				const checked = await checkReferences(db, cache.name, upstreams, hashes, undefined, true);
				stats.automatic_refs_checked = hashes.length;
				await dbBatch(db, [
					db
						.prepare(
							`DELETE FROM broken_reference WHERE cache_id=?1
       AND ref_hash IN (SELECT value FROM json_each(?2)) AND ref_hash NOT IN (SELECT value FROM json_each(?3))`
						)
						.bind(cache.id, JSON.stringify(hashes), JSON.stringify(checked.missing)),
					db
						.prepare(
							`INSERT INTO broken_reference(cache_id,ref_hash,upstream_config,first_missing_at,last_checked_at)
       SELECT ?1,value,?2,?3,?3 FROM json_each(?4) WHERE EXISTS (
         SELECT 1 FROM cache c JOIN broken_purge_state s ON s.cache_id=c.id
         WHERE c.id=?1 AND c.deleted_at IS NULL AND c.purge_broken_after_days=?5 AND s.policy_days=?5 AND s.upstream_config=?2)
       ON CONFLICT(cache_id,ref_hash) DO UPDATE SET
       first_missing_at=CASE WHEN upstream_config=excluded.upstream_config THEN first_missing_at ELSE excluded.first_missing_at END,
       upstream_config=excluded.upstream_config,last_checked_at=excluded.last_checked_at`
						)
						.bind(cache.id, config, now, JSON.stringify(checked.missing), cache.days),
					db
						.prepare(
							`DELETE FROM broken_reference WHERE cache_id=?1 AND ref_hash IN (SELECT value FROM json_each(?2))
       AND NOT EXISTS (SELECT 1 FROM object_ref r JOIN object o ON o.id=r.object_id
       WHERE r.ref_hash=broken_reference.ref_hash AND o.cache_id=?1 AND o.detached_at IS NULL)`
						)
						.bind(cache.id, JSON.stringify(hashes)),
					db
						.prepare(
							`UPDATE broken_purge_state SET after_hash=?2 WHERE cache_id=?1 AND policy_days=?3 AND upstream_config=?4`
						)
						.bind(cache.id, page.next_cursor ?? '', cache.days, config)
				]);
				const observed = await dbAll<{ ref_hash: string; ready: number }>(
					db
						.prepare(
							`SELECT ref_hash,julianday(first_missing_at)<=julianday('now')-?4 AS ready FROM broken_reference
     WHERE cache_id=?1 AND upstream_config=?2 AND ref_hash IN (SELECT value FROM json_each(?3))
	     ORDER BY ref_hash`
						)
						.bind(cache.id, config, JSON.stringify(checked.missing), cache.days)
				);
				const due = observed.results.filter((r) => r.ready);
				stats.automatic_refs_waiting = observed.results.length - due.length;
				// Plan one dependency's entire affected closure at a time. Splitting a
				// combined plan can spend every query on oversized ancestors each night.
				// Rotate independently of discovery, including past oversized closures,
				// so neither they nor the query cap can starve later actionable groups.
				const queue = [
					...due.filter((r) => r.ref_hash > state.purge_after_hash),
					...due.filter((r) => r.ref_hash <= state.purge_after_hash)
				].map((r) => [r.ref_hash]);
				const ready = new Set(due.map((r) => r.ref_hash));
				const retained = deferred.filter((h, i) => i >= slots || ready.has(h));
				// Drop expired or recovered hints only. Keep ready ones durable
				// until their own plan commits, including across interrupted runs.
				if (retained.length !== deferred.length)
					await dbRun(
						db
							.prepare(
								'UPDATE broken_purge_state SET deferred_hashes=?2 WHERE cache_id=?1 AND policy_days=?3 AND upstream_config=?4'
							)
							.bind(cache.id, JSON.stringify(retained), cache.days, config)
					);
				for (const h of priority.reverse()) {
					const index = queue.findIndex(([hash]) => hash === h);
					if (index > 0) queue.unshift(...queue.splice(index, 1));
				}
				return {
					deferredHashes: retained,
					config,
					days: cache.days,
					checkedAt: started,
					queue,
					plans: 0,
					remaining: MAX_REMOVALS,
					stats
				};
			});
			if (!pending) return stats;
			if (scan?.progress) scan.progress.pending = pending;
			await scan?.checkpoint(cache.id);
		} else stats = pending.stats;
		const queue = pending.queue;

		const deferredHashes = (pending.deferredHashes ??= []);
		while (
			queue.length &&
			pending.plans < MAX_PLAN_QUERIES &&
			pending.remaining > 0 &&
			Date.now() - started < WALL_BUDGET_MS
		) {
			const checkedAt = Date.now();
			if (checkedAt - (pending.checkedAt ?? 0) >= REFRESH_MS) {
				// The queue is a subset of the original probe budget under the same config.
				// If a stale persisted queue ever exceeds it, drop pending so it cannot wedge.
				const hashes = queue.flat();
				if (hashes.length * upstreams.length > MAX_LIVE_PROBES) {
					if (scan?.progress) delete scan.progress.pending;
					break;
				}
				const missing = await gcWorkUnit(db, async () => {
					const checked = await checkReferences(db, cache.name, upstreams, hashes, undefined, true);
					const confirmed = JSON.stringify(checked.missing);
					// Never recreate a clock reset by another operation. Unknowns, like
					// recoveries, must start a new observation period before deletion.
					await dbBatch(db, [
						db
							.prepare(
								`DELETE FROM broken_reference WHERE cache_id=?1 AND upstream_config=?2
								 AND ref_hash IN (SELECT value FROM json_each(?3))
								 AND ref_hash NOT IN (SELECT value FROM json_each(?4))`
							)
							.bind(cache.id, config, JSON.stringify(hashes), confirmed),
						db
							.prepare(
								`UPDATE broken_reference SET last_checked_at=?3 WHERE cache_id=?1 AND upstream_config=?2
								 AND ref_hash IN (SELECT value FROM json_each(?4))`
							)
							.bind(cache.id, config, new Date(checkedAt).toISOString(), confirmed)
					]);
					return new Set(checked.missing);
				});
				stats.automatic_refs_checked += hashes.length;
				pending.checkedAt = checkedAt;
				queue.splice(
					0,
					queue.length,
					...queue
						.map((group) => group.filter((hash) => missing.has(hash)))
						.filter((group) => group.length)
				);
				await scan?.checkpoint(cache.id, true);
				continue;
			}
			const references = queue[0];
			// Selection, fresh atomic validation/apply and cursor commit form one
			// unit. Every completed plan (even a protected/oversized one) advances
			// before a budget yield; failed graph queries cannot loop all night.
			// Set inFlight only after gcWorkUnit's pacing gate passes so a budget
			// yield or post-purge checkpoint overload never skips an unattempted entry.
			await gcWorkUnit(db, async () => {
				pending!.inFlight = true;
				const plan = await purgePlan(db, cache.id, references, 0, cache.days);
				const priority = deferredHashes.includes(references[0]);
				const next = deferredHashes.filter((h) => h !== references[0]);
				if (plan.next_cursor !== null) {
					stats.automatic_purge_deferred++;
					console.warn(
						'gc: automatic purge exceeds batch cap; review with nimbus purge --reference',
						{
							cache: cache.name,
							reference: references[0],
							eligibleAtLeast: plan.objects.length + 1,
							limit: MAX_REMOVALS
						}
					);
				} else if (plan.objects.length > pending!.remaining) {
					// Keep looking for smaller groups within this pass's plan cap.
					stats.automatic_purge_deferred++;
					next.push(references[0]);
					console.log('gc: broken closure deferred to a fresh budget', {
						cache: cache.name,
						reference: references[0],
						eligible: plan.objects.length,
						remaining: pending!.remaining
					});
				} else if (plan.objects.length && Date.now() - started < WALL_BUDGET_MS) {
					const operationId = crypto.randomUUID();
					const result = await applyPurge(
						env,
						ctx,
						cache.id,
						cache.name,
						references,
						plan.objects,
						operationId,
						cache.days
					);
					pending!.remaining -= plan.objects.length;
					stats.automatic_objects_removed += result.removed;
					if (result.pending_purge) stats.automatic_purge_pending++;
					console.log('gc: automatic broken-closure purge', {
						cache: cache.name,
						operationId,
						references: references.length,
						reviewed: plan.objects.length,
						removed: result.removed,
						pendingPurge: result.pending_purge
					});
				} else if (plan.objects.length) {
					stats.automatic_purge_deferred++;
					if (priority) return;
				}
				await dbRun(
					db
						.prepare(
							'UPDATE broken_purge_state SET purge_after_hash=COALESCE(?2,purge_after_hash),deferred_hashes=?5 WHERE cache_id=?1 AND policy_days=?3 AND upstream_config=?4'
						)
						.bind(
							cache.id,
							priority ? null : references[0],
							cache.days,
							config,
							next.length ? JSON.stringify(next) : null
						)
				);
				deferredHashes.splice(0, deferredHashes.length, ...next);
			});
			pending.inFlight = false;
			queue.shift();
			pending.plans++;
			await scan?.checkpoint(cache.id, true);
		}
		stats.automatic_purge_deferred += queue.length;
	} catch (error) {
		const resourceError =
			(error instanceof GcDeferred && error.reason === 'resources') || isGcResourceError(error);
		if (!resourceError && scan?.progress?.pending) scan.progress.pending.inFlight = false;
		if (isGcInterrupt(error)) throw error;
		stats.automatic_purge_errors++;
		console.warn('gc: automatic broken-closure pass failed', { cache: cache.name, error });
	}
	return stats;
}
