// Garbage collection, ported from the Rust worker's gc.rs and extended with
// closure-aware retention: an object survives if it is reachable from a fresh
// object or a gc_root, and per-cache size budgets evict least-recently-used
// closures (never individual paths out of a kept closure).
//
// Runs from the scheduled (cron) handler and the manual /_api/v1/gc trigger.
// Every sweep is idempotent; passes are ordered so each exposes work for the
// next (retention deletes objects -> orphans NARs -> orphans chunks -> R2).

import {
	claimOrphanChunks,
	chunkKey,
	dbRun,
	dbFirst,
	isTransientD1Error,
	NAR_FILE_SIZE_EXPR,
	NAR_FILE_SIZE_SUBQUERY,
	PARAM_BATCH,
	pruneRevokedTokens,
	readSession,
	dbBatch
} from './db';
import { sleep, type ExecutionContext } from './platform';
import { allLiveUpstreams, filterUpstreamPaths, VERDICT_ABSENT } from './missing-paths';
import { AsyncMemo } from './async-memo';
import { PURGE_TAG_LIMIT } from './purge';
import { instanceStats, type InstanceStats } from './stats';
import { refreshIngestRollup } from './ingest';
import { candidateTag } from './metadata';
import { narinfoTag } from './store';
import { readRpcResult } from './rpc';
import { retentionCutoff } from './retention-explain';
import { INTEGRITY_PUSH_GRACE_MS, referenceWindow } from './closure-repair';
import { runBrokenClosureGc, type BrokenGcProgress } from './broken-closure-gc';
import { replayPathPurges } from './closure-purge';
import {
	GcDeferred,
	GC_WRITE_BUDGET_ROWS,
	GcPacer,
	pacedGcDatabase,
	gcWorkUnit,
	isGcResourceError,
	isGcInterrupt,
	gcResourceDelayMs,
	gcCheckpoint,
	gcCheckDeadline,
	gcRemainingWriteBudget,
	gcYieldWrites
} from './gc-pacing';

type Env = App.Platform['env'];
type D1 = Env['ATTIC_DB'];

const ABANDONED_CACHE_GRACE_SECS = 7 * 24 * 60 * 60;
/** Upstream "absent" verdicts are rechecked after this long. "Present" rows
 * lazily expire per-upstream (cachedVerdicts applies the upstream's TTL);
 * the prune here only bounds table growth for rows never read again. Never
 * discard a present verdict before its configured upstream TTL expires. */
const UPSTREAM_ABSENT_TTL_SECS = 24 * 60 * 60;
const UPSTREAM_PRESENT_TTL_SECS = 90 * 24 * 60 * 60;
const REF_SYNC_BATCH = 50;
// Bound ordinary fanout before committing a batch, rather than discovering
// thousands of edge writes only after the SQL-time pacer has allowed them.
// One large object's edges stay atomic with its watermark and may exceed this.
const REF_SYNC_MAX_REFS = 250;
const R2_DELETE_BATCH = 1000;
/**
 * Doomed objects fetched per evaluation of the candidate-subgraph CTE in the
 * retention sweep. One parameter batch per page keeps each delete a single
 * statement group; progress checkpoints through `retentionWork` between pages,
 * so a large expiry resumes mid-cache instead of restarting the walk.
 */
const GC_SWEEP = PARAM_BATCH;
/**
 * Closure evictions per size-budget pass per run. Each round costs a handful
 * of D1 queries against the invocation's subrequest budget; a backlog beyond
 * the cap resumes on the next run.
 */
const MAX_EVICTION_ROUNDS = 50;
const MAX_GLOBAL_EVICTION_ROUNDS = 100;

export interface GcStats {
	advisory_phases_deferred: number;
	abandoned_caches_reaped: number;
	detached_objects_reaped: number;
	expired_objects_reaped: number;
	size_evicted_objects: number;
	global_evicted_objects: number;
	orphan_nars_reaped: number;
	orphan_chunks_reaped: number;
	pin_revisions_pruned: number;
	/** Advisory: live objects whose References are neither local nor covered
	 * by an upstream verdict — closures Nix could fail to substitute. */
	incomplete_closure_objects: number;
	/** Uncovered dangling refs run through upstream classification this run. */
	integrity_refs_probed: number;
	refs_synced: number;
	narinfo_tags_purged: number;
	narinfo_tags_queued: number;
	narinfo_tags_failed: number;
	/** 1 when this run did nothing because another run held the GC lock. */
	skipped_lock_held: number;
	[key: string]: number;
}

/** Compact form of the closure-integrity report persisted for the dashboard. */
export interface GcIntegritySummary {
	deferred?: boolean;
	/** Live objects with a Reference neither local nor upstream-covered. */
	incompleteObjects: number;
	/** Store paths of up to INTEGRITY_EXAMPLE_LIMIT affected objects. */
	examples: string[];
}

/** Value of the gc_last_run server_config key. */
export interface GcLastRun {
	/** ISO timestamp of when the run finished. */
	at: string;
	stats: GcStats;
	/** Null when the run skipped the integrity report (size-triggered GC). */
	integrity: GcIntegritySummary | null;
	/** Instance-wide storage totals measured after the run — the dashboards
	 * read these instead of re-aggregating the whole store per page view.
	 * Absent on records persisted before this field existed. */
	instance?: InstanceStats;
}

const GC_LAST_RUN_KEY = 'gc_last_run';
const INTEGRITY_EXAMPLE_LIMIT = 20;

function emptyStats(): GcStats {
	return {
		advisory_phases_deferred: 0,
		abandoned_caches_reaped: 0,
		detached_objects_reaped: 0,
		expired_objects_reaped: 0,
		size_evicted_objects: 0,
		global_evicted_objects: 0,
		orphan_nars_reaped: 0,
		orphan_chunks_reaped: 0,
		pin_revisions_pruned: 0,
		incomplete_closure_objects: 0,
		integrity_refs_probed: 0,
		refs_synced: 0,
		automatic_refs_checked: 0,
		automatic_refs_waiting: 0,
		automatic_objects_removed: 0,
		automatic_purge_deferred: 0,
		automatic_purge_pending: 0,
		automatic_purge_errors: 0,
		narinfo_tags_purged: 0,
		narinfo_tags_queued: 0,
		narinfo_tags_failed: 0,
		skipped_lock_held: 0
	};
}

// Cross-isolate GC mutex (a server_config row, compare-and-set on the
// primary): a manual /gc trigger racing the nightly cron — or a second manual
// trigger — would double the heaviest D1 load in the system, possibly during
// a push. The TTL bounds a lock leaked by a killed run; a healthy run
// releases in its finally. Every sweep is idempotent, so a skipped run loses
// nothing — the next one covers it.
const GC_LOCK_KEY = 'gc_lock';
const GC_LOCK_TTL_MS = 30 * 60 * 1000;

/** Single-statement compare-and-set: stamp `key` with `now` unless it holds
 * a stamp at or after `staleBefore`. dbRun: a transient primary blip would
 * otherwise abort the nightly run at its first statement. */
async function claimStamp(db: D1, key: string, now: number, staleBefore: number): Promise<boolean> {
	const result = await dbRun(
		db
			.prepare(
				'INSERT INTO server_config (key, value) VALUES (?1, ?2) ' +
					'ON CONFLICT (key) DO UPDATE SET value = excluded.value ' +
					'WHERE CAST(server_config.value AS INTEGER) < ?3'
			)
			.bind(key, String(now), staleBefore)
	);
	return (result.meta.changes ?? 0) > 0;
}

/** Take the GC lock; returns a release token, or null when another run holds
 * a live lock. */
async function acquireGcLock(db: D1): Promise<string | null> {
	const now = Date.now();
	return (await claimStamp(db, GC_LOCK_KEY, now, now - GC_LOCK_TTL_MS)) ? String(now) : null;
}

/** Release only our own lock: a run that outlived the TTL and lost the lock
 * to a newer holder must not delete that holder's row. Single-attempt, so an
 * overloaded D1 gets one resource-window cooldown (`cooldown`) and one retry
 * instead of short back-to-back retries; any other failure falls to the TTL. */
async function releaseGcLock(db: D1, token: string, cooldown?: () => Promise<void>): Promise<void> {
	const release = () =>
		dbRun(
			db
				.prepare(`DELETE FROM server_config WHERE key = '${GC_LOCK_KEY}' AND value = ?1`)
				.bind(token),
			{ attempts: 1 }
		);
	try {
		try {
			await release();
		} catch (e) {
			if (!cooldown || !isGcResourceError(e)) throw e;
			await cooldown();
			await release();
		}
	} catch (e) {
		console.warn(`gc: lock release failed; the stale lock expires via its TTL: ${e}`);
	}
}

const MANUAL_GC_KEY = 'gc_manual_at';
/** Instance-wide spacing between manual GC triggers; the lock only prevents
 * overlap, and GC_TRIGGER_LIMITER is per colo. */
export const MANUAL_GC_COOLDOWN_MS = 5 * 60 * 1000;

/** Claim the manual-trigger slot (cron does not take it): null when
 * claimed, else seconds until the cooldown ends. */
export async function claimManualGcSlot(
	db: D1,
	now = Date.now(),
	cooldownMs = MANUAL_GC_COOLDOWN_MS
): Promise<number | null> {
	if (await claimStamp(db, MANUAL_GC_KEY, now, now - cooldownMs)) return null;
	const row = await db
		.prepare(`SELECT value FROM server_config WHERE key = '${MANUAL_GC_KEY}'`)
		.first<{ value: string }>();
	const last = Number(row?.value ?? now);
	return Math.max(1, Math.ceil((last + cooldownMs - now) / 1000));
}

export interface GcOptions {
	dryRun?: boolean;
	ctx?: ExecutionContext;
	integrityReport?: boolean;
	/** Explicit cron-only opt-in; manual/upload-triggered runs never apply it. */
	automaticBrokenPurge?: boolean;
}

export async function runGc(env: Env, opts: GcOptions = {}): Promise<GcStats> {
	const lock = await acquireGcLock(env.ATTIC_DB);
	if (!lock) {
		console.warn('gc: another run holds the lock; skipping');
		return { ...emptyStats(), skipped_lock_held: 1 };
	}
	try {
		return await runGcLocked(env, opts);
	} finally {
		await releaseGcLock(env.ATTIC_DB, lock);
	}
}

interface GcProgress {
	dryRun?: boolean;
	advisoryFailures?: number;
	phase: number;
	cacheAfter: number;
	retentionWork?: {
		cacheId: number;
		retentionPeriod: number;
		cutoff: string;
		afterId: number;
	};
	rootAfter?: number;
	orphanPrepared?: boolean;
	chunkAfter?: number;
	narSizeAfter?: number;
	upstreamPrune?: UpstreamPruneProgress;
	brokenCacheId?: number;
	brokenWork?: BrokenGcProgress;
	integrityWork?: {
		cutoff: string;
		probed: boolean;
		probeAfter?: string;
		probeCount?: number;
		after: number;
		count: number;
		examples: string[];
	};
	stats: GcStats;
	integrity: GcIntegritySummary | null;
	nextAt: number;
	startedAt: string;
}
const GC_JOB_KEY = 'gc_job';
const GC_SLICE_MS = 20_000;
const GC_PHASE_LABELS = [
	'Updating references',
	'Checking deleted caches',
	'Checking pins',
	'Checking detached paths',
	'Checking cache retention',
	'Checking global limits',
	'Checking broken closures',
	'Checking dependency coverage',
	'Reclaiming unreferenced storage',
	'Pruning expired tokens',
	'Pruning upstream checks',
	'Refreshing root statistics',
	'Refreshing usage',
	'Invalidating cached entries',
	'Saving results',
	'Updating query statistics'
];
export interface GcOperation {
	id: string;
	state: 'pending' | 'complete';
	dryRun: boolean;
	phase: string;
	requestedAt: string;
	completedAt?: string;
	nextAt?: number;
	stats: GcStats;
}
function gcOperation(job: GcProgress): GcOperation {
	return {
		id: job.startedAt,
		state: 'pending',
		dryRun: !!job.dryRun,
		phase: GC_PHASE_LABELS[job.phase] ?? 'Finishing',
		requestedAt: job.startedAt,
		nextAt: job.nextAt,
		stats: job.stats
	};
}
export async function readGcOperation(db: D1): Promise<GcOperation | null> {
	const rows = await db
		.prepare("SELECT key,value FROM server_config WHERE key IN ('gc_job','gc_last_operation')")
		.all<{ key: string; value: string }>();
	const active = rows.results.find((r) => r.key === 'gc_job');
	if (active) return gcOperation(JSON.parse(active.value));
	const last = rows.results.find((r) => r.key === 'gc_last_operation');
	return last ? JSON.parse(last.value) : null;
}
/** Queue quickly; cron owns continuation and results survive browser reloads. */
export async function queueGc(env: Env, dryRun = false): Promise<GcOperation> {
	const db = env.ATTIC_DB;
	const lock = await acquireGcLock(db);
	if (!lock) {
		const current = await readGcOperation(db);
		if (current?.state === 'pending') return current;
		throw new Error('Maintenance is busy. Please retry shortly.');
	}
	try {
		const current = await readGcOperation(db);
		if (current?.state === 'pending') return current;
		if (!dryRun) {
			const retry = await claimManualGcSlot(db);
			if (retry)
				throw new Error(`Garbage collection was requested recently. Retry in ${retry} seconds.`);
		}
		const job: GcProgress = {
			phase: 0,
			cacheAfter: 0,
			stats: emptyStats(),
			integrity: null,
			nextAt: Date.now(),
			startedAt: new Date().toISOString(),
			dryRun
		};
		await dbRun(
			db
				.prepare(
					"INSERT INTO server_config(key,value) VALUES('gc_job',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
				)
				.bind(JSON.stringify(job))
		);
		return gcOperation(job);
	} finally {
		await releaseGcLock(db, lock);
	}
}

/** Cron continuations read this one small row while idle. A job never resets
 * at midnight: an unfinished run resumes before another one is started. */
export async function continueScheduledGc(
	env: Env,
	ctx?: ExecutionContext,
	start = false
): Promise<void> {
	const db = env.ATTIC_DB;
	const read = () =>
		dbFirst<{ value: string }>(
			db.prepare(`SELECT value FROM server_config WHERE key='${GC_JOB_KEY}'`),
			{ attempts: 1 }
		);
	const load = async (retry = false): Promise<GcProgress | null> => {
		let row;
		try {
			row = await read();
		} catch (error) {
			if (!retry || !isTransientD1Error(error, true)) throw error;
			const delayMs = isGcResourceError(error) ? gcResourceDelayMs() : 250 + Math.random() * 250;
			console.warn(JSON.stringify({ event: 'nimbus.gc.bootstrap_retry', delayMs, start }));
			await sleep(delayMs);
			row = await read();
		}
		return row ? (JSON.parse(row.value) as GcProgress) : null;
	};
	let lock: string | null = null;
	const pacer = new GcPacer(true, Date.now() + GC_SLICE_MS);
	let job: GcProgress | null = null;
	let cooledDown = false;
	const cooldownOnce = async (until?: number) => {
		if (cooledDown) return;
		cooledDown = true;
		const delay = until !== undefined ? Math.max(0, until - Date.now()) : gcResourceDelayMs();
		if (delay > 0) await sleep(delay);
	};
	const save = () =>
		dbRun(
			db
				.prepare(
					`INSERT INTO server_config(key,value) VALUES('${GC_JOB_KEY}',?1) ` +
						'ON CONFLICT(key) DO UPDATE SET value=excluded.value'
				)
				.bind(JSON.stringify(job)),
			{ attempts: 1 }
		);
	const saveWithCooldown = async (): Promise<void> => {
		try {
			await save();
		} catch (error) {
			if (!isGcResourceError(error) || cooledDown) throw error;
			await cooldownOnce();
			if (job) job.nextAt = Math.max(job.nextAt, Date.now());
			await save();
		}
	};
	try {
		const pending = await load(true);
		if ((!pending && !start) || (pending && pending.nextAt > Date.now())) return;
		lock = await acquireGcLock(db);
		if (!lock) return;
		job = await load();
		if (!job && !start) return;
		if (job && job.nextAt > Date.now()) return;
		job ??= {
			phase: 0,
			cacheAfter: 0,
			stats: emptyStats(),
			integrity: null,
			nextAt: Date.now(),
			startedAt: new Date().toISOString()
		};
		await save();
		const started = Date.now();
		const paced = { ...env, ATTIC_DB: pacedGcDatabase(db, pacer) };
		const yieldRefs = () => pacer.resumeAt > Date.now() || Date.now() - started >= GC_SLICE_MS;
		let lastSavedAt = started;
		const checkpoint = async (force = false) => {
			// Check the soft/resource budget BEFORE issuing an unpaced checkpoint
			// write: if a heavy query just saturated D1's 10s window, deferring
			// here routes through the single cooldown+checkpoint path instead of
			// failing an unpaced write inside a phase's catch block.
			gcCheckpoint(paced.ATTIC_DB);
			if (force || Date.now() - lastSavedAt >= 5_000) {
				await save();
				lastSavedAt = Date.now();
			}
		};
		const cacheDone = async (id: number) => {
			job!.cacheAfter = id;
			delete job!.retentionWork;
			await checkpoint();
		};
		const rootDone = async (id: number) => {
			job!.rootAfter = id;
			await checkpoint();
		};
		const phases = gcPhases(
			paced,
			{
				ctx,
				dryRun: !!job.dryRun,
				automaticBrokenPurge: !job.dryRun,
				integrityReport: !job.dryRun
			},
			job,
			undefined,
			yieldRefs,
			cacheDone,
			rootDone,
			checkpoint
		);
		while (job.phase < phases.length) {
			const [name, run] = phases[job.phase];
			const complete = await run();
			pacer.check(); // A pass may have caught the deferred D1 error internally.
			if (complete !== false) {
				job.phase++;
				job.advisoryFailures = 0;
				job.cacheAfter = 0;
				delete job.retentionWork;
				job.rootAfter = 0;
				job.chunkAfter = 0;
				job.narSizeAfter = 0;
				job.orphanPrepared = false;
			}
			job.nextAt = Math.max(Date.now(), pacer.resumeAt);
			await saveWithCooldown();
			const budgets = pacer.budgets;
			const yielded = complete === false || job.nextAt > Date.now() || budgets.includes('deadline');
			console.log(
				JSON.stringify({
					event: 'nimbus.gc.phase',
					phase: name,
					complete: complete !== false,
					startedAt: job.startedAt,
					yielded,
					budgets: yielded ? budgets : undefined,
					...pacer.totals
				})
			);
			if (yielded) return;
		}
		await dbRun(
			db
				.prepare(
					"INSERT INTO server_config(key,value) VALUES('gc_last_operation',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
				)
				.bind(
					JSON.stringify({
						...gcOperation(job),
						state: 'complete',
						completedAt: new Date().toISOString(),
						phase: 'Complete'
					})
				),
			{ attempts: 1 }
		);
		await dbRun(db.prepare(`DELETE FROM server_config WHERE key='${GC_JOB_KEY}'`), { attempts: 1 });
	} catch (error) {
		const deferred =
			error instanceof GcDeferred
				? error
				: isGcResourceError(error)
					? new GcDeferred(Date.now() + gcResourceDelayMs(), 'resources')
					: undefined;
		const resumeAt = deferred?.until ?? Date.now() + 60_000;
		if (job) job.nextAt = resumeAt;
		const log = deferred?.reason === 'budget' ? console.log : console.warn;
		log(
			JSON.stringify({
				event: 'nimbus.gc.deferred',
				stage: job ? 'phase' : 'bootstrap',
				start,
				phase: job?.phase,
				resumeAt,
				reason: deferred?.reason ?? 'error',
				budgets: deferred?.reason === 'budget' ? deferred.budgets : undefined,
				error: String(error),
				...pacer.totals
			})
		);
		// No checkpoint was acquired or changed. A later cron retries from
		// durable state; do not add cleanup writes while D1 is unavailable.
		if (!lock) return;
		// Let the resource window clear before checkpoint/lock cleanup writes.
		// If canceled here, the last checkpoint and deletion receipts replay safely.
		if (deferred?.reason === 'resources') await cooldownOnce(deferred.until);
		if (
			job &&
			deferred?.reason === 'resources' &&
			(job.phase === 6 || job.phase === 7 || job.phase === 15)
		) {
			const failed = job.phase === 6 ? job.brokenWork?.pending : undefined;
			if (failed?.inFlight && failed.queue.length && job.brokenCacheId !== undefined) {
				failed.inFlight = false;
				const [hash] = failed.queue[0];
				// Fairness cursor only: no mutation is authorized by this failure.
				// A large reference must not starve every later group each night.
				try {
					await dbRun(
						db
							.prepare(
								'UPDATE broken_purge_state SET purge_after_hash=?2 WHERE cache_id=?1 AND policy_days=?3 AND upstream_config=?4'
							)
							.bind(job.brokenCacheId, hash, failed.days, failed.config),
						{ attempts: 1 }
					);
					failed.queue.shift();
					failed.plans++;
					failed.stats.automatic_purge_deferred++;
				} catch (e) {
					console.warn(`gc: broken-purge fairness cursor update failed: ${e}`);
				}
			}

			job.advisoryFailures = (job.advisoryFailures ?? 0) + 1;
			if (job.advisoryFailures >= 3) {
				console.warn(
					JSON.stringify({
						event: 'nimbus.gc.advisory_deferred',
						phase: job.phase,
						failures: job.advisoryFailures
					})
				);
				if (job.phase === 6 && job.brokenWork?.pending) {
					Object.assign(job.stats, job.brokenWork.pending.stats);
					job.stats.automatic_purge_deferred += job.brokenWork.pending.queue.length;
				}
				job.stats.advisory_phases_deferred = (job.stats.advisory_phases_deferred ?? 0) + 1;
				if (job.phase === 7) {
					const prior = await readGcLastRun(db).catch(() => null);
					job.integrity = prior?.integrity ? { ...prior.integrity, deferred: true } : null;
					job.stats.incomplete_closure_objects = job.integrity?.incompleteObjects ?? 0;
				}
				job.phase++;
				job.advisoryFailures = 0;
				job.cacheAfter = 0;
				delete job.retentionWork;
			}
		}
		if (job) await saveWithCooldown().catch((e) => console.warn('gc: checkpoint pending', e));
	} finally {
		if (lock) await releaseGcLock(db, lock, () => sleep(gcResourceDelayMs()));
	}
}

type GcPhase = [name: string, run: () => Promise<boolean | void>];
function gcPhases(
	env: Env,
	opts: GcOptions,
	progress: GcProgress,
	purgeTags: string[] | undefined,
	yieldRefs = () => false,
	cacheDone: (id: number) => Promise<void> = async () => {},
	rootDone: (id: number) => Promise<void> = async () => {},
	checkpoint: (force?: boolean) => Promise<void> = async () => {}
): GcPhase[] {
	const db = env.ATTIC_DB,
		stats = progress.stats,
		dry = opts.dryRun ?? false;
	const write = (name: string, run: () => Promise<unknown>): GcPhase => [
		name,
		async () => {
			if (!dry) await gcWorkUnit(db, run);
		}
	];
	return [
		['references', () => syncObjectRefs(db, stats, yieldRefs)],
		write('abandoned', () => reapAbandonedCaches(db, stats)),
		write('pins', () => prunePinRevisions(db, stats)),
		['detached', () => detachedPass(db, stats, dry, purgeTags, progress.cacheAfter, cacheDone)],
		['retention', () => retentionPass(db, stats, dry, purgeTags, progress, cacheDone, checkpoint)],
		['global', () => gcWorkUnit(db, () => globalSizePass(db, stats, dry, purgeTags))],
		[
			'broken',
			async () => {
				if (!dry && opts.automaticBrokenPurge)
					Object.assign(
						stats,
						await runBrokenClosureGc(env, opts.ctx, {
							cacheId: progress.brokenCacheId,
							progress: (progress.brokenWork ??= {}),
							checkpoint: async (id, force) => {
								progress.brokenCacheId = id;
								await checkpoint(force);
							}
						})
					);
			}
		],
		[
			'integrity',
			async () => {
				if (opts.integrityReport ?? true)
					progress.integrity = await closureIntegrityReport(db, stats, progress, checkpoint);
			}
		],
		[
			'orphans',
			async () => {
				if (!dry) await reapOrphans(env, stats, progress, checkpoint);
			}
		],
		write('tokens', async () => {
			await db
				.prepare('DELETE FROM device_auth WHERE expires_at < ?1')
				.bind(Math.floor(Date.now() / 1000))
				.run()
				.catch((e) => console.warn('gc: device_auth cleanup failed', e));
			await pruneRevokedTokens(db).catch((e) =>
				console.warn('gc: revoked_token cleanup failed', e)
			);
			// Reconcile user.has_pushed for pre-migration pushers or any dropped
			// background flag update; skip scanning object when every user is
			// already marked, and materialize distinct creators once (not correlated).
			const hasUnpushedUser = await db
				.prepare('SELECT 1 FROM user WHERE has_pushed = 0 LIMIT 1')
				.first()
				.catch(() => null);
			if (hasUnpushedUser) {
				await db
					.prepare(
						'UPDATE user SET has_pushed = 1 WHERE has_pushed = 0 ' +
							'AND id IN (SELECT DISTINCT created_by FROM object WHERE created_by IS NOT NULL)'
					)
					.run()
					.catch(() => {});
			}
		}),
		[
			'upstream-prune',
			async () => {
				if (!dry) await pruneUpstreamChecks(db, progress, checkpoint);
			}
		],
		[
			'root-stats',
			async () => {
				if (!dry) await refreshAllGcRootStats(db, progress.rootAfter ?? 0, rootDone);
			}
		],
		[
			'ingest',
			async () => {
				if (dry) return;
				await backfillNarFileSizes(db, progress, checkpoint);
				await gcWorkUnit(db, () =>
					refreshIngestRollup(db).catch((e) => console.warn('gc: ingest rollup failed', e))
				);
			}
		],
		write('purges', async () => {
			if (purgeTags) await purgeNarinfoTags(opts.ctx, purgeTags, stats);
			stats.purge_receipts_pending = (await replayPathPurges(env, opts.ctx)).pending;
		}),
		write('summary', () => persistLastRun(db, stats, progress.integrity)),
		write('analyze', () => db.exec('PRAGMA optimize'))
	];
}

async function runGcLocked(env: Env, opts: GcOptions): Promise<GcStats> {
	const pacer = new GcPacer();
	const progress: GcProgress = {
		phase: 0,
		cacheAfter: 0,
		stats: emptyStats(),
		integrity: null,
		nextAt: 0,
		startedAt: new Date().toISOString()
	};
	const paced = { ...env, ATTIC_DB: pacedGcDatabase(env.ATTIC_DB, pacer) };
	for (const [, run] of gcPhases(paced, opts, progress, [])) await run();
	return progress.stats;
}

/** Best-effort record of the run for the dashboard; never fails the sweep. */
async function persistLastRun(
	db: D1,
	stats: GcStats,
	integrity: GcIntegritySummary | null
): Promise<void> {
	// Measured on the primary right after the sweep, so the dashboards show
	// the post-GC totals rather than a replica's view of the pre-GC ones.
	const instance = await instanceStats(db).catch((e) => {
		console.warn(`gc: instance stats snapshot failed: ${e}`);
		return undefined;
	});
	const payload: GcLastRun = { at: new Date().toISOString(), stats, integrity, instance };
	await dbRun(
		db
			.prepare(
				`INSERT INTO server_config (key, value) VALUES ('${GC_LAST_RUN_KEY}', ?1) ` +
					'ON CONFLICT (key) DO UPDATE SET value = excluded.value'
			)
			.bind(JSON.stringify(payload))
	).catch((e) => console.warn(`gc: last-run summary write failed: ${e}`));
}

/** Counterpart reader for the dashboards: the last persisted run, or null
 * before the first real run (a malformed value is treated the same rather
 * than breaking the page). */
export async function readGcLastRun(db: D1): Promise<GcLastRun | null> {
	const row = await db
		.prepare(`SELECT value FROM server_config WHERE key = '${GC_LAST_RUN_KEY}'`)
		.first<{ value: string }>();
	if (!row) return null;
	try {
		return JSON.parse(row.value) as GcLastRun;
	} catch {
		return null;
	}
}

/**
 * Evict the narinfo of reaped objects from the edge cache. Purges are scoped
 * to the entrypoint that issues them, so this goes through the CachedStore
 * loopback — a purge from the gateway would target its own (empty) cache.
 * Durable acceptance is tracked separately from confirmed eviction.
 */
async function purgeNarinfoTags(
	ctx: ExecutionContext | undefined,
	tags: string[],
	stats: GcStats
): Promise<void> {
	if (tags.length > 0 && !ctx?.exports?.CachedStore) {
		console.warn(`gc: CachedStore unavailable; skipping purge of ${tags.length} narinfo tags`);
	}
	const result = await enqueueTagsBestEffort(ctx, tags);
	stats.narinfo_tags_purged += result.confirmed;
	stats.narinfo_tags_queued += result.queued;
	stats.narinfo_tags_failed += result.failed;
}

/** Routine GC needs durable acceptance, not synchronous eviction. Trust/config
 * mutations and explicit path removal retain purgeTagsBestEffort below. */
export async function enqueueTagsBestEffort(
	ctx: ExecutionContext | undefined,
	tags: string[]
): Promise<{ confirmed: number; queued: number; failed: number }> {
	const store = ctx?.exports?.CachedStore;
	if (!store) return { confirmed: 0, queued: 0, failed: new Set(tags).size };
	const result = { confirmed: 0, queued: 0, failed: 0 };
	result.failed = await eachTagBatch(tags, 'edge purge enqueue', async (batch) => {
		const confirmed = readRpcResult(await store.enqueuePurgeTags(batch), (r) => r.confirmed);
		result[confirmed ? 'confirmed' : 'queued'] += batch.length;
	});
	return result;
}

/**
 * Best-effort edge purge (GC sweeps, path removal, settings saves); returns
 * the number of tags purged. Purges only affect the cache of the entrypoint
 * that issues them, so this goes through the CachedStore loopback — a purge
 * from the gateway would target its own (empty) cache. Batches run
 * sequentially on purpose: purge shares the zone purge API's rate limits.
 * A deferred confirmation is reported here even if the coordinator accepted
 * the tags durably. Routine GC uses enqueueTagsBestEffort instead.
 */
export async function purgeTagsBestEffort(
	ctx: ExecutionContext | undefined,
	tags: string[]
): Promise<number> {
	const store = ctx?.exports?.CachedStore;
	if (!store || tags.length === 0) return 0;
	const failed = await eachTagBatch(tags, 'edge purge', (batch) => store.purgeTags(batch));
	return new Set(tags).size - failed;
}

/** Dedupe `tags`, then run each PURGE_TAG_LIMIT batch in order. A failed batch
 * is logged and counted, never thrown; returns the number of failed tags. */
async function eachTagBatch(
	tags: string[],
	label: string,
	run: (batch: string[]) => Promise<unknown>
): Promise<number> {
	const unique = [...new Set(tags)];
	let failed = 0;
	for (let i = 0; i < unique.length; i += PURGE_TAG_LIMIT) {
		const batch = unique.slice(i, i + PURGE_TAG_LIMIT);
		try {
			await run(batch);
		} catch (error) {
			failed += batch.length;
			console.warn(`${label} failed (${batch.length} tags): ${error}`);
		}
	}
	return failed;
}

/**
 * Derive object_ref rows from object.refs JSON, in id windows so a single
 * statement never writes an unbounded number of rows. Also serves as the
 * initial backfill; the watermark makes reruns cheap.
 *
 * The processed high-water mark is persisted (server_config) rather than
 * derived from MAX(object_ref.object_id): a trailing run of refless objects
 * produces no ref rows, so a derived mark would sit below it forever and
 * every sync — each GC run and each path removal — would rescan that tail.
 * The persisted mark advances atomically with each window's batch (a
 * mid-run kill loses no progress) and only ever forward, so concurrent
 * syncs can't regress it; double-processing is harmless (INSERT OR IGNORE).
 * Missing key = fresh or pre-upgrade DB; fall back to the old derivation.
 *
 * child_id maintenance rides along: new edges resolve inline, and edges that
 * dangled because the referenced path had not been pushed yet resolve once an
 * object in the window supplies it. Closure CTEs traverse child_id, so they
 * only see edges this pass has processed — callers outside runGc
 * (detachClosure) must sync first.
 */
const REF_SYNC_WATERMARK_KEY = 'ref_sync_watermark';

export async function syncObjectRefs(
	db: D1,
	stats?: GcStats,
	shouldYield: () => boolean = () => false
): Promise<boolean> {
	const bounds = await db
		.prepare(
			'SELECT COALESCE(' +
				`(SELECT CAST(value AS INTEGER) FROM server_config WHERE key = '${REF_SYNC_WATERMARK_KEY}'), ` +
				'(SELECT COALESCE(MAX(object_id), 0) FROM object_ref)) AS watermark, ' +
				'COALESCE((SELECT MAX(id) FROM object), 0) AS max_id'
		)
		.first<{ watermark: number; max_id: number }>();
	if (!bounds) return true;

	let batchSize = REF_SYNC_BATCH;
	for (let start = bounds.watermark; start < bounds.max_id;) {
		// Keyset LIMIT skips arbitrarily wide deleted-ID gaps in one query
		// instead of iterating empty id ranges.
		const { results: window } = await db
			.prepare(
				'SELECT id, json_array_length(refs) AS refs FROM object ' +
					'WHERE id > ?1 AND id <= ?2 ORDER BY id LIMIT ?3'
			)
			.bind(start, bounds.max_id, batchSize)
			.all<{ id: number; refs: number }>();
		if (window.length === 0) {
			await db
				.prepare(
					`INSERT INTO server_config (key, value) VALUES ('${REF_SYNC_WATERMARK_KEY}', ?1) ` +
						'ON CONFLICT (key) DO UPDATE SET value = excluded.value ' +
						'WHERE CAST(excluded.value AS INTEGER) > CAST(server_config.value AS INTEGER)'
				)
				.bind(String(bounds.max_id))
				.run();
			break;
		}
		let refs = 0;
		let last = start;
		let capped = false;
		for (const object of window) {
			if (last > start && refs + object.refs > REF_SYNC_MAX_REFS) {
				capped = true;
				break;
			}
			refs += object.refs;
			last = object.id;
		}
		const end = !capped && window.length < batchSize ? bounds.max_id : last;
		const results = await db.batch([
			db
				.prepare(
					'INSERT OR IGNORE INTO object_ref (object_id, ref_hash, child_id) ' +
						'SELECT o.id, substr(j.value, 1, 32), ' +
						'(SELECT o2.id FROM object o2 WHERE o2.cache_id = o.cache_id ' +
						'AND o2.store_path_hash = substr(j.value, 1, 32)) ' +
						'FROM object o, json_each(o.refs) j ' +
						'WHERE o.id > ?1 AND o.id <= ?2 ' +
						'AND length(j.value) >= 32 AND substr(j.value, 1, 32) <> o.store_path_hash'
				)
				.bind(start, end),
			// Objects in this window may be the missing children of older
			// dangling edges (pushes arrive in any order). Driven from the
			// window's objects through idx_object_ref_ref_hash: scanning every
			// dangling edge reads 1.5M rows per window on prod, where most
			// edges dangle for good (upstream-served references). The
			// unary + keeps the planner off idx_object_ref_child for the NULL
			// test, which would be that same scan.
			db
				.prepare(
					'UPDATE object_ref SET child_id = (' +
						'SELECT o2.id FROM object o2 WHERE o2.store_path_hash = object_ref.ref_hash ' +
						'AND o2.cache_id = (SELECT p.cache_id FROM object p WHERE p.id = object_ref.object_id)' +
						') WHERE rowid IN (' +
						'SELECT r.rowid FROM object o2 ' +
						'JOIN object_ref r ON r.ref_hash = o2.store_path_hash AND +r.child_id IS NULL ' +
						'JOIN object p ON p.id = r.object_id AND p.cache_id = o2.cache_id ' +
						'WHERE o2.id > ?1 AND o2.id <= ?2)'
				)
				.bind(start, end),
			db
				.prepare(
					`INSERT INTO server_config (key, value) VALUES ('${REF_SYNC_WATERMARK_KEY}', ?1) ` +
						'ON CONFLICT (key) DO UPDATE SET value = excluded.value ' +
						'WHERE CAST(excluded.value AS INTEGER) > CAST(server_config.value AS INTEGER)'
				)
				.bind(String(Math.min(end, bounds.max_id)))
		]);
		if (stats) stats.refs_synced += results[0]?.meta.changes ?? 0;
		// Fanout, not object count, determines cost. Target ~50 ms of SQL;
		// never grow beyond the initial window, and retain atomic watermarks.
		const ms = results.reduce((n, r) => n + (r.meta.duration ?? 0), 0);
		if (ms > 50) batchSize = Math.max(1, Math.floor((batchSize * 50) / ms));
		else if (ms > 0 && ms < 25) batchSize = Math.min(REF_SYNC_BATCH, batchSize * 2);
		start = end;
		if (start < bounds.max_id && shouldYield()) return false;
	}
	return true;
}

// --- Closure queries ---
//
// Reachability runs inside SQLite as recursive CTEs instead of materializing
// the object graph in Worker memory: a million-object cache would not fit in
// the 128 MB isolate heap, but is routine for a server-side table scan.
// Traversal walks object_ref.child_id — integer index steps, already resolved
// per cache by the ref-sync pass; NULL child_id means the referenced path is
// not in the cache and the edge is skipped.

/**
 * The recursive arm shared by every closure CTE: expand one step along
 * resolved object_ref edges. child_id-only traversal is load-bearing —
 * callers outside runGc must syncObjectRefs first (see its doc).
 */
const closureStep = (cte: string): string =>
	'  UNION' +
	`  SELECT r.child_id FROM ${cte} k` +
	'    JOIN object_ref r ON r.object_id = k.id' +
	'   WHERE r.child_id IS NOT NULL';

/**
 * Objects unreachable from any fresh object or gc_root, in id order after
 * `afterId`. A null cutoff treats every object as fresh (nothing expires).
 * Detached (removed) objects never seed the keep set — they survive only
 * while something live still reaches them.
 */
/** Column list every doomed-row query selects (objectPurgeTags consumes it). */
const DOOMED_COLUMNS =
	'SELECT o.id, o.store_path_hash, o.created_at, o.last_accessed_at, o.detached_at, (SELECT nar_hash FROM nar WHERE nar.id = o.nar_id) AS nar_hash FROM object o';

/**
 * Candidate-subgraph reachability for retention: generalizes REAP_DETACHED_SQL
 * to the set of detached + expired-attached objects rather than walking the
 * entire fresh live graph (which reads 1.5M+ rows on a large cache).
 *
 * A candidate survives iff it is a gc_root, has a direct fresh attached parent
 * (via idx_object_ref_child), or is reachable through candidate edges from one.
 * Mathematically equivalent to walking downward from every fresh/root object,
 * including cycles and detached chains.
 */
const UNREACHABLE_SQL =
	'WITH RECURSIVE candidate(id) AS MATERIALIZED (' +
	'  SELECT id FROM object WHERE cache_id = ?1 AND detached_at IS NOT NULL' +
	'  UNION ALL' +
	'  SELECT id FROM object INDEXED BY idx_object_cache_created WHERE cache_id = ?1 AND detached_at IS NULL' +
	'    AND (?2 IS NOT NULL AND created_at < ?2 AND (last_accessed_at IS NULL OR last_accessed_at < ?2))' +
	'), keep(id) AS (' +
	'  SELECT c.id FROM candidate c CROSS JOIN object o ON o.id = c.id' +
	'   WHERE o.store_path_hash IN (SELECT store_path_hash FROM gc_root WHERE cache_id = ?1)' +
	'      OR EXISTS (' +
	'        SELECT 1 FROM object_ref r INDEXED BY idx_object_ref_child' +
	'          CROSS JOIN object p ON p.id = r.object_id' +
	'         WHERE r.child_id = c.id AND p.cache_id = ?1 AND p.detached_at IS NULL' +
	'           AND (?2 IS NULL OR p.created_at >= ?2 OR p.last_accessed_at >= ?2)' +
	'      )' +
	'  UNION' +
	'  SELECT r.child_id FROM keep k' +
	'    CROSS JOIN object_ref r ON r.object_id = k.id' +
	'    CROSS JOIN object child ON child.id = r.child_id' +
	'   WHERE r.child_id IS NOT NULL AND child.cache_id = ?1' +
	'     AND (child.detached_at IS NOT NULL' +
	'          OR (?2 IS NOT NULL AND child.created_at < ?2 AND (child.last_accessed_at IS NULL OR child.last_accessed_at < ?2)))' +
	'), sweep AS MATERIALIZED (' +
	'SELECT o.id, o.store_path_hash, o.created_at, o.last_accessed_at, o.detached_at, (SELECT nar_hash FROM nar WHERE nar.id = o.nar_id) AS nar_hash' +
	'  FROM candidate c CROSS JOIN object o ON o.id = c.id' +
	' WHERE o.id > ?3 AND o.id NOT IN (SELECT id FROM keep)' +
	' ORDER BY o.id LIMIT ?4)' +
	// Estimate table and index writes only for the limited page. Object deletes
	// touch five indexes plus the detached index if applicable. Edge deletes
	// touch three plus the resolved index. Clearing child_id updates two indexes.
	' SELECT s.*, 6 + (s.detached_at IS NOT NULL) +' +
	' (SELECT 4*COUNT(*) + COUNT(child_id) FROM object_ref WHERE object_id=s.id) +' +
	' (SELECT 3*COUNT(*) FROM object_ref INDEXED BY idx_object_ref_child WHERE child_id=s.id) AS writes' +
	' FROM sweep s ORDER BY s.id';

/**
 * Detached objects nothing live can reach: not reachable from any
 * non-detached object nor from a gc_root closure. These are the rows the
 * removal actually deletes — everything else detached is still someone's
 * dependency and keeps serving until its last referrer goes.
 *
 * Seeded from idx_object_detached_cache rather than walking the entire live
 * graph: a detached object is kept iff it is a gc_root, has any direct
 * non-detached parent (O(1) EXISTS via idx_object_ref_child), or is reachable
 * through detached edges from one.
 */
const REAP_DETACHED_SQL =
	'WITH RECURSIVE keep(id) AS (' +
	'  SELECT o.id FROM object o' +
	'   WHERE o.cache_id = ?1 AND o.detached_at IS NOT NULL AND (' +
	'     o.store_path_hash IN (SELECT store_path_hash FROM gc_root WHERE cache_id = ?1)' +
	'     OR EXISTS (' +
	'       SELECT 1 FROM object_ref r JOIN object p ON p.id = r.object_id' +
	'        WHERE r.child_id = o.id AND p.detached_at IS NULL' +
	'     )' +
	'   )' +
	'  UNION' +
	'  SELECT r.child_id FROM keep k' +
	'    JOIN object_ref r ON r.object_id = k.id' +
	'    JOIN object c ON c.id = r.child_id' +
	'   WHERE r.child_id IS NOT NULL AND c.detached_at IS NOT NULL' +
	') ' +
	DOOMED_COLUMNS +
	' WHERE o.cache_id = ?1 AND o.detached_at IS NOT NULL' +
	'   AND o.id NOT IN (SELECT id FROM keep)';

/**
 * The exclusive closure of a store path: closure(target) minus everything
 * still reachable from objects outside the closure or from gc_roots. These
 * are the rows that become garbage if the target is evicted. Detached
 * objects don't anchor here either (same rule as UNREACHABLE_SQL): a
 * removed-but-not-yet-reaped straggler must not protect closure members
 * from size eviction.
 *
 * Scoped to `target` instead of walking every live object in the cache:
 * `target` is closed under outgoing edges, so an external referrer keeps a
 * target member iff it is live (`detached_at IS NULL`) or in `live_detached`
 * (a detached external object itself kept by a live object or gc_root, read
 * from idx_object_detached_cache).
 */
const EXCLUSIVE_CLOSURE_SQL =
	'WITH RECURSIVE target(id) AS (' +
	'  SELECT id FROM object WHERE cache_id = ?1 AND store_path_hash = ?2' +
	closureStep('target') +
	'), live_detached(id) AS (' +
	'  SELECT o.id FROM object o' +
	'   WHERE o.cache_id = ?1 AND o.detached_at IS NOT NULL' +
	'     AND o.id NOT IN (SELECT id FROM target)' +
	'     AND (' +
	'       o.store_path_hash IN (SELECT store_path_hash FROM gc_root WHERE cache_id = ?1)' +
	'       OR EXISTS (' +
	'         SELECT 1 FROM object_ref r JOIN object p ON p.id = r.object_id' +
	'          WHERE r.child_id = o.id AND p.detached_at IS NULL' +
	'       )' +
	'     )' +
	'  UNION' +
	'  SELECT r.child_id FROM live_detached k' +
	'    JOIN object_ref r ON r.object_id = k.id' +
	'    JOIN object c ON c.id = r.child_id' +
	'   WHERE r.child_id IS NOT NULL AND c.detached_at IS NOT NULL' +
	'     AND c.id NOT IN (SELECT id FROM target)' +
	'), keep(id) AS (' +
	'  SELECT o.id FROM target t CROSS JOIN object o ON o.id = t.id' +
	'   WHERE o.store_path_hash IN (SELECT store_path_hash FROM gc_root WHERE cache_id = ?1)' +
	'      OR EXISTS (' +
	'        SELECT 1 FROM object_ref r JOIN object p ON p.id = r.object_id' +
	'         WHERE r.child_id = o.id' +
	'           AND r.object_id NOT IN (SELECT id FROM target)' +
	'           AND (p.detached_at IS NULL OR p.id IN (SELECT id FROM live_detached))' +
	'      )' +
	closureStep('keep') +
	') ' +
	DOOMED_COLUMNS +
	' WHERE o.id IN (SELECT id FROM target) AND o.id NOT IN (SELECT id FROM keep)';

/**
 * Least-recently-used top-level object in a cache: referenced by nothing else
 * in the cache and not protected by a gc_root closure. child_id is resolved
 * within one cache, so the referrer check needs no cache filter. (Detached
 * top-level objects can't appear here: the detached pass runs first and a
 * detached object with no referrers is reaped by it.)
 */
const OLDEST_TOP_LEVEL_SQL =
	'WITH RECURSIVE protected(id) AS (' +
	'  SELECT o.id FROM object o' +
	'    JOIN gc_root g ON g.cache_id = ?1 AND g.store_path_hash = o.store_path_hash' +
	'   WHERE o.cache_id = ?1' +
	closureStep('protected') +
	') ' +
	'SELECT o.id, o.store_path_hash FROM object o' +
	' WHERE o.cache_id = ?1' +
	'   AND o.id NOT IN (SELECT id FROM protected)' +
	'   AND NOT EXISTS (' +
	'     SELECT 1 FROM object_ref r WHERE r.child_id = o.id AND r.object_id <> o.id' +
	'   )' +
	' ORDER BY MAX(o.created_at, COALESCE(o.last_accessed_at, o.created_at)) ASC LIMIT 1';

/** Deduplicated NAR bytes attributed to a cache (distinct nars, summed). */
const CACHE_SIZE_SQL =
	`SELECT COALESCE(SUM(${NAR_FILE_SIZE_EXPR}), 0) AS n ` +
	'FROM (SELECT DISTINCT nar_id FROM object WHERE cache_id = ?1) o ' +
	'JOIN nar n ON n.id = o.nar_id';

const cacheSizesMemo = new AsyncMemo<Map<number, number>>(5 * 60_000, 1, 10_000);

/**
 * Deduplicated NAR bytes per cache, CACHE_SIZE_SQL's accounting for every
 * cache at once: a NAR shared by several paths in one cache counts once;
 * caches sharing content each count it. Reads denormalized nar.file_size
 * directly, with a fallback subquery for any unbackfilled row.
 */
export function cacheSizes(db: D1): Promise<Map<number, number>> {
	return cacheSizesMemo.get('all', async () => {
		const { results } = await db
			.prepare(
				`SELECT o.cache_id, COALESCE(SUM(${NAR_FILE_SIZE_EXPR}), 0) AS bytes
				 FROM (SELECT DISTINCT cache_id, nar_id FROM object) o
				 JOIN nar n ON n.id = o.nar_id
				 GROUP BY o.cache_id`
			)
			.all<{ cache_id: number; bytes: number }>();
		return new Map(results.map((r) => [r.cache_id, r.bytes]));
	});
}

export interface ProtectingRoot {
	hash: string;
	store_path: string;
	pin_name: string | null;
}

/**
 * The gc_roots in this cache whose closure contains the object, one row per
 * root (a named pin's revisions each appear, labeled with the pin's name).
 * Walks *up* from the object via idx_object_ref_child, so the cost is this
 * path's dependents — bounded by the cache — rather than every pinned
 * closure times its revisions. A cache with no roots never walks.
 */
export async function rootsProtecting(
	db: D1,
	cacheId: number,
	objectId: number
): Promise<ProtectingRoot[]> {
	const { results } = await db
		.prepare(
			`WITH RECURSIVE anc(id) AS (
			   SELECT ?2 WHERE EXISTS (SELECT 1 FROM gc_root WHERE cache_id = ?1)
			   UNION
			   SELECT r.object_id FROM anc a JOIN object_ref r ON r.child_id = a.id
			 )
			 SELECT DISTINCT o.store_path_hash AS hash, o.store_path, pn.name AS pin_name
			 FROM anc
			 JOIN object o ON o.id = anc.id AND o.cache_id = ?1
			 JOIN gc_root g ON g.cache_id = ?1 AND g.store_path_hash = o.store_path_hash
			 LEFT JOIN pin pn ON pn.id = g.pin_id`
		)
		.bind(cacheId, objectId)
		.all<ProtectingRoot>();
	return results;
}

/**
 * Combined ancestor inspection for the path detail page: walks up
 * `object_ref.child_id` ONCE to collect both any protecting gc_roots and
 * whether a qualifying live/fresh ancestor exists (avoiding two identical
 * recursive CTE traversals).
 */
export async function inspectPathAncestors(
	db: D1,
	cacheId: number,
	objectId: number,
	opts: { checkPins: boolean; checkAncestor: boolean; ancestorCutoffIso: string | null }
): Promise<{ roots: ProtectingRoot[]; hasQualifyingAncestor: boolean }> {
	if (!opts.checkPins && !opts.checkAncestor) {
		return { roots: [], hasQualifyingAncestor: false };
	}
	const { results } = await db
		.prepare(
			`WITH RECURSIVE anc(id) AS (
			   SELECT ?2
			   UNION
			   SELECT r.object_id FROM anc a JOIN object_ref r ON r.child_id = a.id
			 )
			 SELECT 'root' AS kind, o.store_path_hash AS hash, o.store_path, pn.name AS pin_name
			 FROM anc
			 JOIN object o ON o.id = anc.id AND o.cache_id = ?1
			 JOIN gc_root g ON g.cache_id = ?1 AND g.store_path_hash = o.store_path_hash
			 LEFT JOIN pin pn ON pn.id = g.pin_id
			 WHERE ?3 = 1
			 UNION ALL
			 SELECT 'anc' AS kind, '' AS hash, '' AS store_path, NULL AS pin_name
			 WHERE ?4 = 1 AND EXISTS (
			   SELECT 1 FROM object o
			    WHERE o.id IN (SELECT id FROM anc) AND o.id <> ?2
			      AND o.detached_at IS NULL
			      AND (?5 IS NULL OR o.created_at >= ?5 OR o.last_accessed_at >= ?5)
			 )`
		)
		.bind(
			cacheId,
			objectId,
			opts.checkPins ? 1 : 0,
			opts.checkAncestor ? 1 : 0,
			opts.ancestorCutoffIso
		)
		.all<{ kind: string; hash: string; store_path: string; pin_name: string | null }>();

	const roots: ProtectingRoot[] = [];
	const seen = new Set<string>();
	let hasQualifyingAncestor = false;
	for (const row of results) {
		if (row.kind === 'anc') {
			hasQualifyingAncestor = true;
		} else {
			const key = `${row.hash}\0${row.store_path}\0${row.pin_name ?? ''}`;
			if (!seen.has(key)) {
				seen.add(key);
				roots.push({ hash: row.hash, store_path: row.store_path, pin_name: row.pin_name });
			}
		}
	}
	return { roots, hasQualifyingAncestor };
}

/** Whether `syncObjectRefs` has unprocessed objects past its watermark. */
export async function hasUnsyncedObjectRefs(db: D1): Promise<boolean> {
	const bounds = await db
		.prepare(
			'SELECT COALESCE(' +
				`(SELECT CAST(value AS INTEGER) FROM server_config WHERE key = '${REF_SYNC_WATERMARK_KEY}'), ` +
				'(SELECT COALESCE(MAX(object_id), 0) FROM object_ref)) AS watermark, ' +
				'COALESCE((SELECT MAX(id) FROM object), 0) AS max_id'
		)
		.first<{ watermark: number; max_id: number }>();
	return !!bounds && bounds.watermark < bounds.max_id;
}

interface DoomedRow {
	created_at: string;
	last_accessed_at: string | null;
	detached_at: string | null;
	id: number;
	store_path_hash: string;
	nar_hash: string | null;
}

/** Edge entries a reaped object invalidates: its narinfo, and the cached
 * candidate metadata that still names its cache as a holder of the path and
 * the NAR. Targeted on purpose — a global candidates purge on every sweep
 * cold-starts every root-proxy resolution. */
function objectPurgeTags(cacheName: string, row: DoomedRow): string[] {
	const tags = [
		narinfoTag(cacheName, row.store_path_hash),
		candidateTag('path', row.store_path_hash)
	];
	if (row.nar_hash) tags.push(candidateTag('nar', row.nar_hash));
	return tags;
}

/**
 * Closure-aware retention per cache. Runs only for caches with a time window
 * or size budget configured. An object survives while it is reachable from a
 * fresh object or a gc_root; over-budget caches then evict least-recently-used
 * top-level closures (never individual paths out of a kept closure).
 */
async function retentionPass(
	db: D1,
	stats: GcStats,
	dryRun: boolean,
	purgeTags: string[] | undefined,
	progress: GcProgress,
	cacheDone: (id: number) => Promise<void> = async () => {},
	checkpoint: (force?: boolean) => Promise<void> = async () => {}
): Promise<void> {
	const caches = (
		await db
			.prepare(
				'SELECT id, name, retention_period, retention_max_bytes FROM cache ' +
					'WHERE deleted_at IS NULL AND (retention_period IS NOT NULL OR retention_max_bytes IS NOT NULL) ' +
					'AND id > ?1 ORDER BY id'
			)
			.bind(progress.cacheAfter)
			.all<{
				id: number;
				name: string;
				retention_period: number | null;
				retention_max_bytes: number | null;
			}>()
	).results;

	for (const cache of caches) {
		try {
			if (cache.retention_period != null) {
				// Resume a paginated sweep with its original cutoff only while the
				// cache's retention policy matches; a policy edit invalidates saved
				// progress so longer retention immediately protects surviving rows.
				const work =
					progress.retentionWork?.cacheId === cache.id &&
					progress.retentionWork.retentionPeriod === cache.retention_period
						? progress.retentionWork
						: {
								cacheId: cache.id,
								retentionPeriod: cache.retention_period,
								cutoff: new Date(retentionCutoff(Date.now(), cache.retention_period)).toISOString(),
								afterId: 0
							};
				await reapUnreachable(db, cache.name, work, dryRun, purgeTags, stats, progress, checkpoint);
			}
			if (cache.retention_max_bytes != null) {
				stats.size_evicted_objects += await evictCacheToBudget(db, cache, dryRun, purgeTags);
			}
			await cacheDone(cache.id);
		} catch (e) {
			if (isGcInterrupt(e)) throw e;
			console.warn(`gc: retention pass failed for cache ${cache.name}: ${e}`);
		}
	}
}

/** Each destructive snapshot must see uploads since the previous slice (or
 * eviction round). The watermark is atomic, so interrupted refreshes resume
 * before a victim is selected. No old victim list survives a yield. */
function gcGraphWork<T>(db: D1, work: () => Promise<T>): Promise<T> {
	return gcWorkUnit(db, async () => {
		await syncObjectRefs(db, undefined, () => {
			// Each window has committed its watermark; yielding here is safe
			// because no deletion victims have been selected yet.
			gcCheckpoint(db);
			return false;
		});
		gcCheckDeadline(db);
		return work();
	});
}

/** Delete (or count, when dry) everything unreachable from fresh/root objects.
 * Depends on Phase 3 (detachedPass) running immediately before Phase 4: when no
 * attached object is expired, Phase 3 has already reaped every unreachable
 * detached object, so the reachability walk is skipped entirely. */
async function reapUnreachable(
	db: D1,
	cacheName: string,
	work: NonNullable<GcProgress['retentionWork']>,
	dryRun: boolean,
	purgeTags: string[] | undefined,
	stats: GcStats,
	progress: GcProgress,
	checkpoint: (force?: boolean) => Promise<void>
): Promise<void> {
	const { cacheId, retentionPeriod, cutoff } = work;
	// Skip the closure CTE when starting a fresh cache sweep and no attached
	// object is expired. Resumed sweeps (afterId > 0) skip this preflight
	// because earlier pages may have deleted the last expired attached parents
	// of a still-remaining detached tail. Range-scan publications first,
	// then exclude paths pulled within the window.
	if (work.afterId === 0) {
		const hasCandidate = await db
			.prepare(
				'SELECT 1 FROM object INDEXED BY idx_object_cache_created WHERE cache_id = ?1 ' +
					'AND detached_at IS NULL AND created_at < ?2 AND (last_accessed_at IS NULL OR last_accessed_at < ?2) LIMIT 1'
			)
			.bind(cacheId, cutoff)
			.first();
		if (!hasCandidate) {
			delete progress.retentionWork;
			return;
		}
	}

	let afterId = work.afterId;
	for (;;) {
		let truncated = false;
		const sweep = await gcGraphWork(db, async () => {
			const rows = (
				await db
					.prepare(UNREACHABLE_SQL)
					.bind(cacheId, cutoff, afterId, GC_SWEEP)
					.all<DoomedRow & { writes: number }>()
			).results;
			if (!dryRun && rows.length) {
				// One receipt (insert and state transition), plus object and edge
				// writes. Respect remaining write capacity in the current pacing
				// window while still letting a single high-fanout object make progress.
				const writeBudget = gcRemainingWriteBudget(db);
				let writes = 5;
				for (const [index, row] of rows.entries()) {
					writes += row.writes;
					if (index > 0 && writes > writeBudget) {
						rows.length = index;
						truncated = true;
						break;
					}
				}
				const removed = await deleteObjects(db, rows, cacheId, cacheName, {
					mode: 'retention',
					cutoff
				});
				purgeTags?.push(...removed.flatMap((o) => objectPurgeTags(cacheName, o)));
				stats.expired_objects_reaped += removed.length;
			} else stats.expired_objects_reaped += rows.length;
			return rows;
		});
		if (sweep.length === 0) {
			delete progress.retentionWork;
			return;
		}
		afterId = sweep[sweep.length - 1].id;

		if (!truncated && sweep.length < GC_SWEEP) {
			delete progress.retentionWork;
			return;
		}
		progress.retentionWork = { cacheId, retentionPeriod, cutoff, afterId };
		if (truncated) gcYieldWrites(db);
		await checkpoint();
	}
}

/**
 * Evict least-recently-used top-level closures until the cache fits its size
 * budget. gc_root closures are exempt (the budget can be exceeded by pins
 * alone). Dry runs report a single round: without deleting, the measured size
 * never drops.
 */
async function evictCacheToBudget(
	db: D1,
	cache: { id: number; name: string; retention_max_bytes: number | null },
	dryRun: boolean,
	purgeTags: string[] | undefined
): Promise<number> {
	const budget = sizeBudget(
		async () => (await db.prepare(CACHE_SIZE_SQL).bind(cache.id).first<{ n: number }>())?.n ?? 0,
		cache.retention_max_bytes ?? Infinity
	);
	let evicted = 0;
	for (let round = 0; round < MAX_EVICTION_ROUNDS; round++) {
		const result = await gcWorkUnit(db, async () => {
			if (!(await budget.over())) return null;
			const victim = await db.prepare(OLDEST_TOP_LEVEL_SQL).bind(cache.id).first<DoomedRow>();
			if (!victim) {
				console.warn(`gc: cache ${cache.name} over size budget with only protected closures left`);
				return null;
			}
			return reapExclusive(db, cache.id, cache.name, victim.store_path_hash, dryRun);
		});
		if (!result) break;
		// A fully guarded victim pauses eviction for this cache until the next run.
		if (!result.count) break;
		evicted += result.count;
		if (dryRun) break;
		if (result.bytes === null) budget.invalidate();
		else budget.freed(result.bytes);
		purgeTags?.push(...result.tags);
	}
	return evicted;
}

/** Keep selection and deletion together: pacing must not add a ten-second
 * sleep after taking a reachability snapshot. Recompute on every new round. */
async function reapExclusive(
	db: D1,
	cacheId: number,
	cacheName: string,
	hash: string,
	dry: boolean
) {
	return gcGraphWork(db, async () => {
		const rows = (await db.prepare(EXCLUSIVE_CLOSURE_SQL).bind(cacheId, hash).all<DoomedRow>())
			.results;
		const ids = rows.map((r) => r.id);
		const bytes = dry || !ids.length ? 0 : await narBytesOf(db, ids);
		const removed = dry
			? rows
			: await deleteObjects(db, rows, cacheId, cacheName, { mode: 'size' });
		return {
			count: removed.length,
			bytes: removed.length === rows.length ? bytes : null,
			tags: dry ? [] : removed.flatMap((r) => objectPurgeTags(cacheName, r))
		};
	});
}

/**
 * Running size for an eviction loop. The exact measure aggregates every
 * chunkref in scope, so re-running it per round made a deep eviction cost
 * rounds × the whole store in rows read. Each round subtracts an estimate
 * of what it freed (an upper bound: chunks shared with surviving NARs stay),
 * and the loop only re-measures to confirm once the estimate says the limit
 * is met.
 */
function sizeBudget(measure: () => Promise<number>, limit: number) {
	let size: number | undefined;
	let estimated = false;
	return {
		async over(): Promise<boolean> {
			if (size === undefined || (estimated && size <= limit)) {
				size = await measure();
				estimated = false;
			}
			return size > limit;
		},
		freed(bytes: number): void {
			size = (size ?? 0) - bytes;
			estimated = true;
		},
		invalidate(): void {
			size = undefined;
			estimated = false;
		}
	};
}

/** Deduplicated bytes of the NARs behind these (still present) objects. */
async function narBytesOf(db: D1, objectIds: number[]): Promise<number> {
	if (objectIds.length === 0) return 0;
	const row = await db
		.prepare(
			`SELECT COALESCE(SUM(${NAR_FILE_SIZE_EXPR}), 0) AS n ` +
				'FROM (SELECT DISTINCT nar_id FROM object WHERE id IN (SELECT value FROM json_each(?1))) o ' +
				'JOIN nar n ON n.id = o.nar_id'
		)
		.bind(JSON.stringify(objectIds))
		.first<{ n: number }>();
	return row?.n ?? 0;
}

/** Clear incoming edges, delete metadata and journal invalidations atomically.
 * Keep receipts small and replay-safe: an ambiguous committed response must
 * not let a retry delete an object that has since been re-pushed. */
async function deleteObjects(
	db: D1,
	rows: DoomedRow[],
	cacheId: number,
	cacheName: string,
	guard: { mode: 'retention'; cutoff: string } | { mode: 'detached' | 'size' }
): Promise<DoomedRow[]> {
	const removed: DoomedRow[] = [];
	const snapshot = ({ id, created_at, last_accessed_at, detached_at }: DoomedRow) => ({
		id,
		created_at,
		last_accessed_at,
		detached_at
	});
	// Size eviction intentionally removes fresh parents in the selected closure;
	// carrying all closure snapshots lets the guard detect a revival/touch on a
	// closure ancestor outside the current page.
	const closure = guard.mode === 'size' ? JSON.stringify(rows.map(snapshot)) : '[]';
	for (let i = 0; i < rows.length; i += PARAM_BATCH) {
		if (i > 0) gcCheckDeadline(db);
		const page = rows.slice(i, i + PARAM_BATCH);
		const id = 'gc:' + crypto.randomUUID();
		const eligible = `SELECT json_extract(j.value,'$.id') FROM path_purge p,json_each(p.objects) j
			WHERE p.id=?1 AND p.state='pending'`;
		// Walk UP from this page through unanchored ancestors via idx_object_ref_child
		// (stopping at fresh/external anchors so we never traverse the live graph),
		// detect any concurrent pin, touch, revival, or unsynced parent anywhere in
		// that ancestor subgraph, and propagate protection back down into this page.
		const result = await dbBatch<{ id: number }>(db, [
			db
				.prepare(
					`INSERT OR IGNORE INTO path_purge(id,cache_id,cache_name,objects,created_at)
				WITH RECURSIVE page AS MATERIALIZED (
					SELECT o.id, o.store_path_hash, o.nar_id, o.created_at, o.last_accessed_at,
						   o.detached_at, j.value AS snapshot
					FROM json_each(?5) j CROSS JOIN object o ON o.id=json_extract(j.value,'$.id')
					WHERE o.cache_id=?2
				), closure AS MATERIALIZED (
					SELECT CAST(json_extract(j.value,'$.id') AS INTEGER) AS id, j.value AS snapshot
					FROM json_each(?8) j
				), unsynced_refs(ref_hash) AS MATERIALIZED (
					SELECT DISTINCT substr(ref.value,1,32)
					FROM object p NOT INDEXED CROSS JOIN json_each(p.refs) ref
					WHERE p.id > COALESCE(
						(SELECT CAST(value AS INTEGER) FROM server_config WHERE key='${REF_SYNC_WATERMARK_KEY}'),
						(SELECT COALESCE(MAX(object_id),0) FROM object_ref))
					AND p.cache_id=?2 AND p.detached_at IS NULL
					AND length(ref.value) >= 32 AND substr(ref.value,1,32) <> p.store_path_hash
				), anc(id) AS (
					SELECT id FROM page
					UNION
					SELECT p.id
					FROM anc a
					CROSS JOIN object_ref r INDEXED BY idx_object_ref_child ON r.child_id=a.id
					CROSS JOIN object p ON p.id=r.object_id
					WHERE p.cache_id=?2
						AND NOT (
							(?6 <> 'size' AND p.detached_at IS NULL AND
								(?7 IS NULL OR p.created_at >= ?7 OR (p.last_accessed_at IS NOT NULL AND p.last_accessed_at >= ?7)))
							OR (?6 = 'size' AND p.detached_at IS NULL AND p.id NOT IN (SELECT id FROM closure))
						)
				), direct_anchor(id) AS (
					SELECT o.id
					FROM anc a CROSS JOIN object o ON o.id=a.id
					LEFT JOIN page pg ON pg.id=o.id
					LEFT JOIN closure cl ON cl.id=o.id
					WHERE
						(pg.id IS NOT NULL AND (
							o.created_at IS NOT json_extract(pg.snapshot,'$.created_at')
							OR o.last_accessed_at IS NOT json_extract(pg.snapshot,'$.last_accessed_at')
							OR o.detached_at IS NOT json_extract(pg.snapshot,'$.detached_at')
						))
						OR (cl.id IS NOT NULL AND (
							o.created_at IS NOT json_extract(cl.snapshot,'$.created_at')
							OR o.last_accessed_at IS NOT json_extract(cl.snapshot,'$.last_accessed_at')
							OR o.detached_at IS NOT json_extract(cl.snapshot,'$.detached_at')
						))
						OR (?6 <> 'size' AND o.detached_at IS NULL AND
							(?7 IS NULL OR o.created_at >= ?7 OR (o.last_accessed_at IS NOT NULL AND o.last_accessed_at >= ?7)))
						OR (?6 = 'size' AND o.detached_at IS NULL AND cl.id IS NULL)
						OR o.store_path_hash IN (SELECT store_path_hash FROM gc_root WHERE cache_id=?2)
						OR o.store_path_hash IN (SELECT ref_hash FROM unsynced_refs)
						OR EXISTS (
							SELECT 1 FROM object_ref r INDEXED BY idx_object_ref_child
							CROSS JOIN object p ON p.id=r.object_id
							WHERE r.child_id=o.id AND p.cache_id=?2 AND p.detached_at IS NULL
							AND (
								(?6 <> 'size' AND (?7 IS NULL OR p.created_at >= ?7 OR (p.last_accessed_at IS NOT NULL AND p.last_accessed_at >= ?7)))
								OR (?6 = 'size' AND p.id NOT IN (SELECT id FROM closure))
							)
						)
				), protected(id) AS (
					SELECT id FROM direct_anchor
					UNION
					SELECT r.child_id FROM protected k CROSS JOIN object_ref r ON r.object_id=k.id
					WHERE r.child_id IN (SELECT id FROM anc)
				)
				SELECT ?1,?2,?3,json_group_array(json_object(
					'id',o.id,'hash',o.store_path_hash,'nar_hash',n.nar_hash)),?4
				FROM page o LEFT JOIN nar n ON n.id=o.nar_id
				WHERE o.id NOT IN (SELECT id FROM protected) HAVING COUNT(*)>0`
				)
				.bind(
					id,
					cacheId,
					cacheName,
					new Date().toISOString(),
					JSON.stringify(page.map(snapshot)),
					guard.mode,
					guard.mode === 'retention' ? guard.cutoff : null,
					closure
				),
			db.prepare(`UPDATE object_ref SET child_id=NULL WHERE child_id IN (${eligible})`).bind(id),
			db.prepare(`DELETE FROM object_ref WHERE object_id IN (${eligible})`).bind(id),
			db.prepare(`DELETE FROM object WHERE id IN (${eligible}) RETURNING id`).bind(id),
			db
				.prepare(
					`UPDATE path_purge SET removed=changes(),state='deleted' WHERE id=?1 AND state='pending'`
				)
				.bind(id)
		]);
		let pageRemoved: DoomedRow[];
		if (result[3].results.length > 0) {
			const deleted = new Set(result[3].results.map((row) => row.id));
			pageRemoved = page.filter((row) => deleted.has(row.id));
		} else if ((result[0].meta.changes ?? 0) === 0) {
			// Recover committed rows if dbBatch retried after an ambiguous commit.
			const receipt = await dbFirst<{ objects: string; state: string }>(
				db.prepare('SELECT objects, state FROM path_purge WHERE id=?1').bind(id)
			);
			if (receipt?.state === 'deleted') {
				const ids = new Set((JSON.parse(receipt.objects) as { id: number }[]).map((row) => row.id));
				pageRemoved = page.filter((row) => ids.has(row.id));
			} else {
				pageRemoved = [];
			}
		} else {
			pageRemoved = [];
		}
		removed.push(...pageRemoved);
		// Stop multi-page eviction/detached reaping if any row in this page was
		// concurrently protected so later pages recompute against the updated graph.
		if (pageRemoved.length < page.length) break;
	}
	return removed;
}

/** LRU top-level object across all caches, gc_root closures exempt. */
const GLOBAL_OLDEST_TOP_LEVEL_SQL =
	'WITH RECURSIVE protected(id) AS (' +
	'  SELECT o.id FROM object o' +
	'    JOIN gc_root g ON g.cache_id = o.cache_id AND g.store_path_hash = o.store_path_hash' +
	closureStep('protected') +
	') ' +
	'SELECT o.id, o.cache_id AS cache_id, o.store_path_hash, c.name AS cache_name' +
	'  FROM object o JOIN cache c ON c.id = o.cache_id AND c.deleted_at IS NULL' +
	' WHERE NOT EXISTS (SELECT 1 FROM protected p WHERE p.id = o.id)' +
	'   AND NOT EXISTS (' +
	'     SELECT 1 FROM object_ref r WHERE r.child_id = o.id AND r.object_id <> o.id' +
	'   )' +
	' ORDER BY MAX(o.created_at, COALESCE(o.last_accessed_at, o.created_at)) ASC LIMIT 1';

/**
 * Valid chunk bytes still reachable through some object, i.e. what the orphan
 * pass cannot reclaim. The working measure inside the eviction loop: a NAR's
 * bytes only stop counting once its last object (in any cache) is gone, so
 * paths shared with another cache never free storage.
 */
const REFERENCED_CHUNK_BYTES_SQL =
	'SELECT COALESCE(SUM(ch.file_size), 0) AS n FROM chunk ch ' +
	"WHERE ch.state = 'V' AND EXISTS (" +
	'SELECT 1 FROM chunkref cr JOIN object o ON o.nar_id = cr.nar_id WHERE cr.chunk_id = ch.id)';

/** The global storage ceiling (server_config.global_max_bytes), or null when
 *  unset or not a positive number — exactly when globalSizePass skips. */
export async function readGlobalMaxBytes(db: D1): Promise<number | null> {
	const row = await db
		.prepare("SELECT value FROM server_config WHERE key = 'global_max_bytes'")
		.first<{ value: string }>();
	const limit = row ? Number(row.value) : NaN;
	return Number.isFinite(limit) && limit > 0 ? limit : null;
}

/**
 * Global physical-storage ceiling (server_config.global_max_bytes): when total
 * deduplicated chunk bytes exceed the limit, evict least-recently-used
 * top-level closures across ALL caches until under it. gc_root closures are
 * exempt. Dry runs report a single round: without deleting, the measured
 * total never drops.
 */
async function globalSizePass(
	db: D1,
	stats: GcStats,
	dryRun: boolean,
	purgeTags: string[] | undefined
): Promise<void> {
	const limit = await readGlobalMaxBytes(db);
	if (limit === null) return;

	const totalRow = await db
		.prepare("SELECT COALESCE(SUM(file_size), 0) AS n FROM chunk WHERE state = 'V'")
		.first<{ n: number }>();
	if ((totalRow?.n ?? 0) <= limit) return;

	const budget = sizeBudget(
		async () => (await db.prepare(REFERENCED_CHUNK_BYTES_SQL).first<{ n: number }>())?.n ?? 0,
		limit
	);
	let over = true;
	for (let round = 0; round < MAX_GLOBAL_EVICTION_ROUNDS; round++) {
		over = await budget.over();
		if (!over) break;
		const victim = await db
			.prepare(GLOBAL_OLDEST_TOP_LEVEL_SQL)
			.first<{ id: number; cache_id: number; store_path_hash: string; cache_name: string }>();
		if (!victim) break;
		const result = await reapExclusive(
			db,
			victim.cache_id,
			victim.cache_name,
			victim.store_path_hash,
			dryRun
		);
		if (!result.count) break;
		stats.global_evicted_objects += result.count;
		if (dryRun) return;
		if (result.bytes === null) budget.invalidate();
		else budget.freed(result.bytes);
		purgeTags?.push(...result.tags);
		gcCheckpoint(db);
	}
	if (over) {
		console.warn('gc: still over global limit after eviction pass');
	}
}

export interface GcRootInfo {
	hash: string;
	note: string | null;
	/** Named pin this row is a revision of; null for anonymous quick pins. */
	pinName: string | null;
	keepRevisions: number | null;
	createdAt: string;
	/** False when no live object matches the pinned hash (pin has no effect). */
	inCache: boolean;
	closureObjects: number;
	closureBytes: number;
}

/** Object count and deduplicated NAR bytes of one store path's closure. */
const CLOSURE_STATS_SQL =
	'WITH RECURSIVE cl(id) AS (' +
	'  SELECT id FROM object WHERE cache_id = ?1 AND store_path_hash = ?2' +
	closureStep('cl') +
	') ' +
	'SELECT (SELECT COUNT(*) FROM cl) AS objects, ' +
	`COALESCE((SELECT SUM(${NAR_FILE_SIZE_EXPR}) FROM nar n ` +
	'WHERE n.id IN (SELECT DISTINCT o.nar_id FROM object o ' +
	'WHERE o.id IN (SELECT id FROM cl))), 0) AS bytes';

/** Compute and persist one root's closure stats; returns them. */
async function refreshGcRootStats(
	db: D1,
	cacheId: number,
	hash: string
): Promise<{ objects: number; bytes: number }> {
	const row = await db
		.prepare(CLOSURE_STATS_SQL)
		.bind(cacheId, hash)
		.first<{ objects: number; bytes: number }>();
	const stats = { objects: row?.objects ?? 0, bytes: row?.bytes ?? 0 };
	await db
		.prepare(
			'UPDATE gc_root SET closure_objects = ?1, closure_bytes = ?2, stats_at = ?3 ' +
				'WHERE cache_id = ?4 AND store_path_hash = ?5'
		)
		.bind(stats.objects, stats.bytes, new Date().toISOString(), cacheId, hash)
		.run();
	return stats;
}

const NAR_SIZE_BACKFILL_BATCH = 200;

/**
 * Incrementally backfill denormalized `nar.file_size` for pre-migration rows
 * under GcPacer, avoiding an unbounded deploy-time migration lock. Once all
 * legacy valid NARs are populated, this exits after one empty scan.
 */
async function backfillNarFileSizes(
	db: D1,
	progress: GcProgress,
	checkpoint: () => Promise<void>
): Promise<void> {
	let after = progress.narSizeAfter ?? 0;
	for (;;) {
		const lastId = await gcWorkUnit(db, async () => {
			const { results: ids } = await db
				.prepare(
					"SELECT id FROM nar WHERE id > ?1 AND state = 'V' AND file_size IS NULL ORDER BY id LIMIT ?2"
				)
				.bind(after, NAR_SIZE_BACKFILL_BATCH)
				.all<{ id: number }>();
			if (ids.length === 0) return null;
			await db
				.prepare(
					`UPDATE nar SET file_size = ${NAR_FILE_SIZE_SUBQUERY} ` +
						'WHERE id IN (SELECT value FROM json_each(?1)) AND file_size IS NULL'
				)
				.bind(JSON.stringify(ids.map((r) => r.id)))
				.run();
			return ids.length < NAR_SIZE_BACKFILL_BATCH ? -1 : ids[ids.length - 1].id;
		});
		if (lastId === null || lastId === -1) {
			progress.narSizeAfter = 0;
			return;
		}
		after = lastId;
		progress.narSizeAfter = after;
		await checkpoint();
	}
}

/** Keyset cursor survives budget/deadline yields. Finish the read/update pair
 * before checkpointing a root, and never queue work for later roots eagerly. */
async function refreshAllGcRootStats(
	db: D1,
	after = 0,
	done: (id: number) => Promise<void> = async () => {}
): Promise<void> {
	for (;;) {
		const roots = (
			await db
				.prepare(
					'SELECT id, cache_id, store_path_hash FROM gc_root WHERE id > ?1 ORDER BY id LIMIT 100'
				)
				.bind(after)
				.all<{ id: number; cache_id: number; store_path_hash: string }>()
		).results;
		for (const root of roots) {
			try {
				await gcWorkUnit(db, () => refreshGcRootStats(db, root.cache_id, root.store_path_hash));
			} catch (error) {
				if (error instanceof GcDeferred) throw error;
				console.warn(`gc: root stats refresh failed for ${root.store_path_hash}: ${error}`);
			}
			after = root.id;
			await done(after);
		}
		if (roots.length < 100) return;
	}
}

/**
 * GC roots for a cache, each with the size of the closure it protects. Serves
 * the stats cached by the GC refresh; a root without stats (fresh pin) or
 * with an empty closure (pin not yet effective — the empty-closure query is
 * cheap) is recomputed inline so state changes show up without waiting for
 * the nightly run.
 */
export async function listGcRoots(env: Env, cacheId: number): Promise<GcRootInfo[]> {
	const db = env.ATTIC_DB;
	const read = readSession(db);
	const roots = (
		await read
			.prepare(
				'SELECT g.store_path_hash, g.note, g.created_at, g.closure_objects, g.closure_bytes, ' +
					'g.stats_at, p.name AS pin_name, p.keep_revisions ' +
					'FROM gc_root g LEFT JOIN pin p ON p.id = g.pin_id ' +
					'WHERE g.cache_id = ?1 ORDER BY p.name IS NULL, p.name, g.created_at DESC'
			)
			.bind(cacheId)
			.all<{
				store_path_hash: string;
				note: string | null;
				created_at: string;
				closure_objects: number | null;
				closure_bytes: number | null;
				stats_at: string | null;
				pin_name: string | null;
				keep_revisions: number | null;
			}>()
	).results;

	// For empty-closure roots that already have stats_at, check in one batched
	// replica query whether their store_path_hash actually landed in `object`
	// before triggering a primary write + recursive CTE recomputation.
	const emptyHashes = [
		...new Set(
			roots
				.filter((r) => r.stats_at != null && (r.closure_objects ?? 0) === 0)
				.map((r) => r.store_path_hash)
		)
	];
	const nowPresent = new Set<string>();
	if (emptyHashes.length > 0) {
		const { results } = await read
			.prepare(
				'SELECT store_path_hash FROM object WHERE cache_id = ?1 ' +
					'AND store_path_hash IN (SELECT value FROM json_each(?2))'
			)
			.bind(cacheId, JSON.stringify(emptyHashes))
			.all<{ store_path_hash: string }>();
		for (const row of results) nowPresent.add(row.store_path_hash);
	}

	return Promise.all(
		roots.map(async (root) => {
			let objects = root.closure_objects ?? 0;
			let bytes = root.closure_bytes ?? 0;
			if (root.stats_at == null || (objects === 0 && nowPresent.has(root.store_path_hash))) {
				({ objects, bytes } = await refreshGcRootStats(db, cacheId, root.store_path_hash));
			}
			return {
				hash: root.store_path_hash,
				note: root.note,
				pinName: root.pin_name,
				keepRevisions: root.keep_revisions,
				createdAt: root.created_at,
				inCache: objects > 0,
				closureObjects: objects,
				closureBytes: bytes
			};
		})
	);
}

export interface PinInfo {
	name: string;
	keepRevisions: number | null;
	keepDays: number | null;
	/** Newest first; the first entry is the current revision. */
	revisions: { hash: string; createdAt: string; note: string | null }[];
}

/** Named pins with their revision history (the /pin API's list shape). */
export async function listPins(env: Env, cacheId: number): Promise<PinInfo[]> {
	const { results } = await env.ATTIC_DB.prepare(
		'SELECT p.name, p.keep_revisions, p.keep_days, g.store_path_hash, g.created_at, g.note ' +
			'FROM pin p LEFT JOIN gc_root g ON g.pin_id = p.id ' +
			'WHERE p.cache_id = ?1 ORDER BY p.name, g.created_at DESC, g.id DESC'
	)
		.bind(cacheId)
		.all<{
			name: string;
			keep_revisions: number | null;
			keep_days: number | null;
			store_path_hash: string | null;
			created_at: string | null;
			note: string | null;
		}>();
	const pins = new Map<string, PinInfo>();
	for (const row of results) {
		let pin = pins.get(row.name);
		if (!pin) {
			pin = {
				name: row.name,
				keepRevisions: row.keep_revisions,
				keepDays: row.keep_days,
				revisions: []
			};
			pins.set(row.name, pin);
		}
		if (row.store_path_hash) {
			pin.revisions.push({
				hash: row.store_path_hash,
				createdAt: row.created_at ?? '',
				note: row.note
			});
		}
	}
	return [...pins.values()];
}

/** The full union closure of one or more store paths within a cache (ids only). */
const CLOSURES_IDS_SQL =
	'WITH RECURSIVE cl(id) AS (' +
	'  SELECT id FROM object WHERE cache_id = ?1 AND store_path_hash IN (SELECT value FROM json_each(?2))' +
	closureStep('cl') +
	') SELECT id FROM cl';

/**
 * Remove one or more store paths: mark their closures detached, then immediately
 * reap whatever nothing live can still reach (with one edge purge). Removal
 * never breaks another path's closure — detached-but-referenced objects keep
 * serving and are reaped by later GC runs once their last referrer goes.
 * Pinned paths are left alone (unpin first). Returns detached/reaped counts.
 */
export async function detachClosures(
	env: Env,
	ctx: ExecutionContext | undefined,
	cacheId: number,
	cacheName: string,
	hashes: string[]
): Promise<{ detached: number; reaped: number }> {
	if (hashes.length === 0) return { detached: 0, reaped: 0 };
	const db = env.ATTIC_DB;
	// Closure CTEs only see edges the ref-sync pass has processed; sync once
	// so recently pushed objects are linked (watermark makes this cheap).
	await syncObjectRefs(db);
	const marked = await db
		.prepare(
			`UPDATE object SET detached_at = ?3 WHERE id IN (${CLOSURES_IDS_SQL}) ` +
				'AND detached_at IS NULL ' +
				'AND store_path_hash NOT IN (SELECT store_path_hash FROM gc_root WHERE cache_id = ?1)'
		)
		.bind(cacheId, JSON.stringify(hashes), new Date().toISOString())
		.run();

	const result = await reapDetachedForCache(db, cacheId, cacheName);
	await purgeTagsBestEffort(ctx, result.tags);
	return { detached: marked.meta.changes ?? 0, reaped: result.count };
}

export async function detachClosure(
	env: Env,
	ctx: ExecutionContext | undefined,
	cacheId: number,
	cacheName: string,
	hash: string
): Promise<{ detached: number; reaped: number }> {
	return detachClosures(env, ctx, cacheId, cacheName, [hash]);
}

/**
 * Delete the reapable detached objects of one cache and return the narinfo
 * tags of what was deleted — the delete+purge pairing every caller must
 * uphold (detachClosure purges immediately; the GC pass batches).
 */
async function reapDetachedForCache(db: D1, cacheId: number, cacheName: string) {
	return gcGraphWork(db, async () => {
		const doomed = (await db.prepare(REAP_DETACHED_SQL).bind(cacheId).all<DoomedRow>()).results;
		if (doomed.length === 0) return { count: 0, tags: [] as string[] };
		const removed = await deleteObjects(db, doomed, cacheId, cacheName, { mode: 'detached' });
		return { count: removed.length, tags: removed.flatMap((d) => objectPurgeTags(cacheName, d)) };
	});
}

/**
 * Reap detached objects whose last live referrer has since disappeared —
 * stragglers detachClosure could not delete at removal time.
 */
async function detachedPass(
	db: D1,
	stats: GcStats,
	dryRun: boolean,
	purgeTags: string[] | undefined,
	afterCache = 0,
	cacheDone: (id: number) => Promise<void> = async () => {}
): Promise<void> {
	const caches = (
		await db
			.prepare(
				'SELECT DISTINCT c.id, c.name FROM object o JOIN cache c ON c.id = o.cache_id ' +
					'WHERE o.detached_at IS NOT NULL AND c.deleted_at IS NULL AND c.id > ?1 ORDER BY c.id'
			)
			.bind(afterCache)
			.all<{ id: number; name: string }>()
	).results;
	for (const cache of caches) {
		try {
			if (dryRun) {
				const doomed = (await db.prepare(REAP_DETACHED_SQL).bind(cache.id).all<DoomedRow>())
					.results;
				stats.detached_objects_reaped += doomed.length;
			} else {
				const result = await reapDetachedForCache(db, cache.id, cache.name);
				stats.detached_objects_reaped += result.count;
				purgeTags?.push(...result.tags);
			}
			await cacheDone(cache.id);
		} catch (e) {
			if (isGcInterrupt(e)) throw e;
			console.warn(`gc: detached pass failed for cache ${cache.name}: ${e}`);
		}
	}
}

/**
 * Enforce keep_revisions / keep_days on named pins: revisions beyond the
 * limits are unpinned (their gc_root rows deleted). The current (newest)
 * revision is never pruned; unpinned paths then age out via normal retention.
 */
async function prunePinRevisions(db: D1, stats: GcStats): Promise<void> {
	try {
		const result = await db
			.prepare(
				'DELETE FROM gc_root WHERE id IN (' +
					'SELECT id FROM (' +
					'  SELECT g.id, g.created_at, p.keep_revisions, p.keep_days,' +
					'         ROW_NUMBER() OVER (PARTITION BY g.pin_id ORDER BY g.created_at DESC, g.id DESC) AS rn' +
					'  FROM gc_root g JOIN pin p ON p.id = g.pin_id' +
					') WHERE rn > 1 AND (' +
					'  (keep_revisions IS NOT NULL AND rn > keep_revisions)' +
					"  OR (keep_days IS NOT NULL AND datetime(created_at) < datetime('now', '-' || keep_days || ' days'))" +
					'))'
			)
			.run();
		stats.pin_revisions_pruned = result.meta.changes ?? 0;
	} catch (e) {
		if (isGcInterrupt(e)) throw e;
		console.warn(`gc: pin revision prune failed: ${e}`);
	}
}

/** A rotating bounded scan keeps both already-broken and unseen hashes fair.
 * Probe results are advisory; uncertainty never authorizes deletion. */
const INTEGRITY_PROBE_LIMIT = 250;
const INTEGRITY_PROBE_CURSOR = 'gc_integrity_probe_after';

async function probeUncoveredRefs(
	db: D1,
	stats: GcStats,
	work: NonNullable<GcProgress['integrityWork']>,
	checkpoint: () => Promise<void>
): Promise<void> {
	// Advisory discovery reads tolerate replica lag (6h push grace) and stay
	// paced through pacedGcDatabase.withSession; verdict/cursor writes stay on db.
	// allLiveUpstreams opens its own read session via hedgedRead.
	const read = readSession(db);
	const upstreams = await allLiveUpstreams(db);
	if (!upstreams.length) {
		work.probed = true;
		await checkpoint();
		return;
	}
	if (work.probeAfter === undefined) {
		const row = await read
			.prepare('SELECT value FROM server_config WHERE key=?1')
			.bind(INTEGRITY_PROBE_CURSOR)
			.first<{ value: string }>();
		work.probeAfter = row?.value ?? '';
	}
	while (!work.probed) {
		await gcWorkUnit(db, async () => {
			const window = await referenceWindow(read, work.probeAfter);
			const remaining = INTEGRITY_PROBE_LIMIT - (work.probeCount ?? 0);
			const { results } = window.end
				? await read
						.prepare(
							`
    WITH candidates(ref_hash) AS (
      SELECT CAST(value AS TEXT) FROM json_each(?1) j
      WHERE NOT EXISTS (SELECT 1 FROM upstream_check uc WHERE uc.store_path_hash=j.value AND uc.present <> ${VERDICT_ABSENT})
    )
    SELECT r.ref_hash AS h FROM candidates r
    WHERE EXISTS (
      SELECT 1 FROM object_ref e INDEXED BY idx_object_ref_ref_hash
      CROSS JOIN object o ON o.id=e.object_id
      WHERE e.ref_hash=r.ref_hash AND e.child_id IS NULL
        AND o.detached_at IS NULL AND o.created_at < ?2
    )
    LIMIT ?3
   `
						)
						.bind(JSON.stringify(window.hashes), work.cutoff, remaining + 1)
						.all<{ h: string }>()
				: { results: [] };
			const hashes = results.slice(0, remaining).map((r) => r.h);
			if (hashes.length) {
				const { deferred } = await filterUpstreamPaths(db, upstreams, hashes);
				stats.integrity_refs_probed += hashes.length - deferred.length;
			}
			work.probeCount = (work.probeCount ?? 0) + hashes.length;
			work.probeAfter =
				results.length > remaining ? hashes.at(-1)! : window.more ? window.end! : '';
			work.probed = work.probeCount >= INTEGRITY_PROBE_LIMIT || !work.probeAfter;
			if (work.probed)
				await dbRun(
					db
						.prepare(
							'INSERT INTO server_config(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
						)
						.bind(INTEGRITY_PROBE_CURSOR, work.probeAfter)
				);
		});
		await checkpoint();
	}
}

/**
 * Advisory closure-completeness monitor (the cachix invariant, adapted to
 * the redirect design): count live objects with a Reference that is neither
 * resolved locally nor known to any upstream. These closures would fail to
 * substitute; the count surfaces in GC stats, the log, and the persisted
 * last-run summary — it does not block serving. Returns null on failure.
 */
async function closureIntegrityReport(
	db: D1,
	stats: GcStats,
	progress: GcProgress,
	checkpoint: () => Promise<void>
): Promise<GcIntegritySummary | null> {
	try {
		const work = (progress.integrityWork ??= {
			cutoff: new Date(Date.now() - INTEGRITY_PUSH_GRACE_MS).toISOString(),
			probed: false,
			after: 0,
			count: 0,
			examples: []
		});
		// Swallowed separately from the outer catch: a failed probe must not
		// null the report, which still counts fine from cached verdicts. Runs
		// on dry runs too — verdict rows are the same probe cache any
		// read-path request fills, not GC state.
		if (!work.probed)
			await probeUncoveredRefs(db, stats, work, checkpoint).catch((e) => {
				if (isGcInterrupt(e)) throw e;
				console.warn(`gc: integrity ref probe failed: ${e}`);
				work.probed = true;
			});
		// Drive bounded pages by the object PK on a read replica session (still
		// paced via pacedGcDatabase.withSession). EXISTS counts each parent once
		// and stops at its first uncovered edge, without DISTINCT over the whole
		// reference graph or a second graph scan just to collect examples.
		const read = readSession(db);
		while (true) {
			const { results } = await gcWorkUnit(db, () =>
				read
					.prepare(
						`
				SELECT o.id, o.store_path AS p,
				 o.detached_at IS NULL AND o.created_at < ?2 AND EXISTS (
				 SELECT 1 FROM object_ref r WHERE r.object_id=o.id AND r.child_id IS NULL
				 AND NOT EXISTS (SELECT 1 FROM upstream_check uc
				 WHERE uc.store_path_hash=r.ref_hash AND uc.present <> ${VERDICT_ABSENT})) AS incomplete
				 FROM object o WHERE o.id > ?1 ORDER BY o.id LIMIT 256
			`
					)
					.bind(work.after, work.cutoff)
					.all<{ id: number; p: string; incomplete: number }>()
			);
			if (!results.length) break;
			const missing = results.filter((r) => r.incomplete).map((r) => r.p);
			work.count += missing.length;
			work.examples = [...work.examples, ...missing].sort().slice(0, INTEGRITY_EXAMPLE_LIMIT);
			work.after = results.at(-1)!.id;
			await checkpoint();
		}
		stats.incomplete_closure_objects = work.count;
		if (work.count > 0) {
			console.warn(`gc: ${work.count} objects have references neither local nor upstream-covered`);
		}
		return { incompleteObjects: work.count, examples: work.examples };
	} catch (e) {
		if (isGcInterrupt(e)) throw e;
		console.warn(`gc: closure integrity report failed: ${e}`);
		return null;
	}
}

/** Hard-reap caches soft-deleted longer than the grace period ago. */
async function reapAbandonedCaches(db: D1, stats: GcStats): Promise<void> {
	const cutoff = new Date(Date.now() - ABANDONED_CACHE_GRACE_SECS * 1000).toISOString();
	try {
		const doomed = 'SELECT id FROM cache WHERE deleted_at IS NOT NULL AND deleted_at < ?1';
		// Avoid scanning object/object_ref through empty DELETE subqueries.
		if (!(await db.prepare(`${doomed} LIMIT 1`).bind(cutoff).first())) return;
		const results = await db.batch(
			[
				`DELETE FROM object_ref WHERE object_id IN (SELECT id FROM object WHERE cache_id IN (${doomed}))`,
				`DELETE FROM gc_root WHERE cache_id IN (${doomed})`,
				`DELETE FROM pin WHERE cache_id IN (${doomed})`,
				`DELETE FROM cache_upstream WHERE cache_id IN (${doomed})`,
				`DELETE FROM object WHERE cache_id IN (${doomed})`,
				'DELETE FROM cache WHERE deleted_at IS NOT NULL AND deleted_at < ?1'
			].map((sql) => db.prepare(sql).bind(cutoff))
		);
		stats.abandoned_caches_reaped = results[results.length - 1]?.meta.changes ?? 0;
	} catch (e) {
		if (isGcInterrupt(e)) throw e;
		console.warn(`gc: abandoned cache reap failed: ${e}`);
	}
}

/**
 * Delete NARs with no objects (1h grace), then chunks with no chunkrefs
 * (R2 + D1). Held rows (holders_count > 0) are skipped — an in-flight dedup
 * has claimed them — and holds older than a day are treated as leaked by a
 * crashed request and recovered first (a real request lives minutes at most).
 */
async function reapOrphans(
	env: Env,
	stats: GcStats,
	progress: GcProgress,
	checkpoint: () => Promise<void>
): Promise<void> {
	const db = env.ATTIC_DB;
	if (!progress.orphanPrepared) {
		await gcWorkUnit(db, async () => {
			try {
				const orphanNar =
					'NOT EXISTS (SELECT 1 FROM object o WHERE o.nar_id = nar.id) ' +
					"AND datetime(nar.created_at) < datetime('now', '-1 hours')";
				const results = await db.batch([
					db.prepare(
						'UPDATE nar SET holders_count = 0, held_at = NULL WHERE holders_count > 0 ' +
							"AND (held_at IS NULL OR datetime(held_at) < datetime('now', '-1 day')) " +
							`AND ${orphanNar}`
					),
					db.prepare(
						'DELETE FROM chunkref WHERE nar_id IN ' +
							`(SELECT nar.id FROM nar WHERE nar.holders_count = 0 AND ${orphanNar})`
					),
					db.prepare(`DELETE FROM nar WHERE holders_count = 0 AND ${orphanNar}`)
				]);
				stats.orphan_nars_reaped += results[results.length - 1]?.meta.changes ?? 0;
			} catch (error) {
				if (isGcInterrupt(error)) throw error;
				console.warn(`gc: orphan NAR reap failed: ${error}`);
			}
			await db
				.prepare(
					'UPDATE chunk SET holders_count = 0, held_at = NULL WHERE holders_count > 0 ' +
						"AND (held_at IS NULL OR datetime(held_at) < datetime('now', '-1 day')) " +
						'AND NOT EXISTS (SELECT 1 FROM chunkref cr WHERE cr.chunk_id = chunk.id)'
				)
				.run();
		});
		progress.orphanPrepared = true;
		await checkpoint();
	}
	for (;;) {
		const batch = await gcWorkUnit(db, async () => {
			const claimed = await claimOrphanChunks(db, progress.chunkAfter ?? 0, R2_DELETE_BATCH);
			const keys = claimed.map(chunkKey).filter((k): k is string => k !== null);
			try {
				if (keys.length) await env.CACHE_BUCKET.delete(keys);
			} catch (error) {
				// Leave failed rows for the next sweep, as before; do not prevent
				// later batches from finishing in this run.
				console.warn(`gc: failed to delete ${keys.length} R2 chunk objects: ${error}`);
				return claimed;
			}
			if (claimed.length) {
				const result = await db
					.prepare("DELETE FROM chunk WHERE state='D' AND id IN (SELECT value FROM json_each(?1))")
					.bind(JSON.stringify(claimed.map((c) => c.id)))
					.run();
				stats.orphan_chunks_reaped += result.meta.changes ?? 0;
			}
			return claimed;
		});
		if (!batch.length) return;
		progress.chunkAfter = Math.max(...batch.map((c) => c.id));
		await checkpoint();
		if (batch.length < R2_DELETE_BATCH) return;
	}
}

interface UpstreamCheckKey {
	upstream_id: number;
	store_path_hash: string;
}
interface UpstreamPruneProgress {
	at: string;
	through?: UpstreamCheckKey;
	after?: UpstreamCheckKey;
}
const UPSTREAM_PRUNE_SCAN_ROWS = 256;
// Bounded so each DELETE stays tiny under D1's write-amplification pacing
// (~48 rows × 3 indexed writes = 144 rows written per batch).
const UPSTREAM_PRUNE_DELETE_ROWS = Math.floor((PARAM_BATCH - 3) / 2);
// Live expiry recheck evaluated atomically during DELETE so concurrent
// refreshes or upstream TTL edits never lose a live verdict.
const upstreamCheckExpired =
	`(upstream_check.present = ${VERDICT_ABSENT} AND upstream_check.checked_at < ?1) ` +
	`OR (upstream_check.present <> ${VERDICT_ABSENT} AND upstream_check.checked_at < ?2 ` +
	'AND julianday(upstream_check.checked_at) < julianday(?3) - ' +
	'(SELECT ttl FROM upstream WHERE id = upstream_check.upstream_id) / 86400.0) ' +
	'OR NOT EXISTS (SELECT 1 FROM upstream WHERE id = upstream_check.upstream_id)';

/** Scan the verdict table once in bounded primary-key windows. No expiry
 * index: its hot-write cost exceeds the nightly scan saving. Fixed cutoffs
 * and an upper key keep this run finite under concurrent pushes. Every
 * DELETE rechecks expiry, so a verdict refreshed after selection survives.
 * A lost deletion response may replay a window; deleting expired keys is
 * idempotent, and the cursor advances only after a confirmed batch.
 */
export async function pruneUpstreamChecks(
	db: D1,
	progress: { upstreamPrune?: UpstreamPruneProgress } = {},
	checkpoint: (force?: boolean) => Promise<void> = async () => {}
): Promise<void> {
	const work = (progress.upstreamPrune ??= { at: new Date().toISOString() });
	if (!work.through) {
		const last = await db
			.prepare(
				'SELECT upstream_id, store_path_hash FROM upstream_check ' +
					'ORDER BY upstream_id DESC, store_path_hash DESC LIMIT 1'
			)
			.first<UpstreamCheckKey>();
		if (!last) {
			delete progress.upstreamPrune;
			return;
		}
		work.through = last;
		await checkpoint();
	}
	const at = new Date(work.at).getTime();
	const absentCutoff = new Date(at - UPSTREAM_ABSENT_TTL_SECS * 1000).toISOString();
	const presentFloor = new Date(at - UPSTREAM_PRESENT_TTL_SECS * 1000).toISOString();
	const cutoffs = [absentCutoff, presentFloor, work.at];
	while (true) {
		const complete = await gcWorkUnit(db, async () => {
			// Evaluate scan-side expiry in JS with precomputed ISO cutoffs to avoid
			// per-row julianday() and correlated TTL subqueries across the whole table.
			const upstreams = (
				await db.prepare('SELECT id, ttl FROM upstream').all<{ id: number; ttl: number }>()
			).results;
			const cutoffByUpstream = new Map<number, string>();
			for (const u of upstreams) {
				cutoffByUpstream.set(u.id, new Date(at - u.ttl * 1000).toISOString());
			}
			const after = work.after;
			const { results: rows } = await db
				.prepare(
					'SELECT upstream_id, store_path_hash, present, checked_at ' +
						'FROM upstream_check WHERE (upstream_id, store_path_hash) <= (?1, ?2) ' +
						(after ? 'AND (upstream_id, store_path_hash) > (?3, ?4) ' : '') +
						`ORDER BY upstream_id, store_path_hash LIMIT ${UPSTREAM_PRUNE_SCAN_ROWS}`
				)
				.bind(
					work.through!.upstream_id,
					work.through!.store_path_hash,
					...(after ? [after.upstream_id, after.store_path_hash] : [])
				)
				.all<UpstreamCheckKey & { present: number; checked_at: string }>();
			if (!rows.length) return true;
			let pending: [number, string][] = [];
			for (let i = 0; i < rows.length; i++) {
				const row = rows[i];
				const upstreamCutoff = cutoffByUpstream.get(row.upstream_id);
				const expired =
					upstreamCutoff === undefined ||
					(row.present === VERDICT_ABSENT
						? row.checked_at < absentCutoff
						: row.checked_at < presentFloor && row.checked_at < upstreamCutoff);
				if (expired) pending.push([row.upstream_id, row.store_path_hash]);
				if (pending.length < UPSTREAM_PRUNE_DELETE_ROWS && i < rows.length - 1) continue;
				if (pending.length) {
					const keys = pending.map((_, j) => `(?${4 + j * 2}, ?${5 + j * 2})`).join(',');
					await db
						.prepare(
							`DELETE FROM upstream_check WHERE (${upstreamCheckExpired}) ` +
								`AND (upstream_id, store_path_hash) IN (${keys})`
						)
						.bind(...cutoffs, ...pending.flatMap((r) => r))
						.run();
					pending = [];
				}
				work.after = { upstream_id: row.upstream_id, store_path_hash: row.store_path_hash };
				// Selection is not permission to delete later: the SQL above checks
				// current expiry. Each committed chunk is a safe checkpoint even
				// inside this page's work unit, before any more writes begin.
				await checkpoint();
			}
			return rows.length < UPSTREAM_PRUNE_SCAN_ROWS;
		});
		if (complete) {
			delete progress.upstreamPrune;
			return;
		}
	}
}
