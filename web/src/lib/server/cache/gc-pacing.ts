import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { sleep } from './platform';
import { isD1Overload, noteD1Overload } from './d1-pressure';

/** Maintenance policy, not a D1 quota: leave headroom for foreground work. */
export const GC_WINDOW_MS = 10_000;
export const GC_SQL_BUDGET_MS = 500;
export const GC_WRITE_BUDGET_ROWS = 1_000;
const pacers = new WeakMap<D1Database, GcPacer>();
export type GcBudget = 'sql' | 'writes' | 'deadline' | 'pressure';

export const isGcResourceError = isD1Overload;

/** Jittered wait for D1's resource window to clear. */
export const gcResourceDelayMs = (): number => GC_WINDOW_MS + Math.random() * 5_000;

export class GcDeferred extends Error {
	constructor(
		readonly until: number,
		readonly reason: 'resources' | 'budget',
		readonly budgets: GcBudget[] = []
	) {
		super(`GC deferred: ${reason}`);
	}
}

/** Errors a pass's catch-and-warn must rethrow: the run yields/cools down
 * rather than skipping the work as a per-item failure. */
export const isGcInterrupt = (error: unknown): boolean =>
	error instanceof GcDeferred || isGcResourceError(error);

/** One invocation's accounting. No promises escape to another I/O context. */
export class GcPacer {
	private recent: { at: number; ms: number; written: number }[] = [];
	private deferred: GcDeferred | undefined;
	private tail: Promise<unknown> = Promise.resolve();
	private workDepth = 0;
	private lastSlow = -Infinity;
	private pauseUntil = 0;
	readonly totals = {
		sqlMs: 0,
		rowsRead: 0,
		rowsWritten: 0,
		waitMs: 0,
		statements: 0,
		wallMs: 0,
		pressureWaitMs: 0
	};

	constructor(
		private background = false,
		private deadline = Infinity
	) {}

	/** Include every exhausted budget; deferred errors retain the trigger snapshot. */
	get budgets(): GcBudget[] {
		if (this.deferred) return this.deferred.budgets;
		const now = Date.now();
		const recent = this.recent.filter((s) => s.at + GC_WINDOW_MS > now);
		const budgets: GcBudget[] = [];
		if (recent.reduce((sum, s) => sum + s.ms, 0) >= GC_SQL_BUDGET_MS) budgets.push('sql');
		if (recent.reduce((sum, s) => sum + s.written, 0) >= GC_WRITE_BUDGET_ROWS)
			budgets.push('writes');
		if (this.background && now >= this.deadline) budgets.push('deadline');
		if (this.background && this.pauseUntil > now && this.pauseUntil >= this.deadline)
			budgets.push('pressure');
		return budgets;
	}

	private delay(): number {
		const now = Date.now();
		this.recent = this.recent.filter((s) => s.at + GC_WINDOW_MS > now);
		let spent = this.recent.reduce((sum, s) => sum + s.ms, 0);
		let written = this.recent.reduce((sum, s) => sum + s.written, 0);
		if (spent < GC_SQL_BUDGET_MS && written < GC_WRITE_BUDGET_ROWS) return 0;
		for (const sample of this.recent) {
			spent -= sample.ms;
			written -= sample.written;
			if (spent < GC_SQL_BUDGET_MS && written < GC_WRITE_BUDGET_ROWS)
				return sample.at + GC_WINDOW_MS - now;
		}
		return 0;
	}

	get resumeAt(): number {
		return this.deferred?.until ?? Date.now() + this.delay();
	}

	remainingWriteBudget(): number {
		const now = Date.now();
		this.recent = this.recent.filter((s) => s.at + GC_WINDOW_MS > now);
		const written = this.recent.reduce((sum, s) => sum + s.written, 0);
		return Math.max(0, GC_WRITE_BUDGET_ROWS - written);
	}

	/** Yield when a deletion batch was intentionally truncated to stay within the
	 * remaining 10s write window, rather than looping on tiny stub pages just to
	 * cross GC_WRITE_BUDGET_ROWS. */
	yieldWrites(): void {
		if (!this.background) return;
		const now = Date.now();
		this.recent = this.recent.filter((s) => s.at + GC_WINDOW_MS > now);
		const oldestWrite = this.recent.find((s) => s.written > 0);
		const until = Math.max(this.resumeAt, oldestWrite ? oldestWrite.at + GC_WINDOW_MS : now);
		if (until > now) {
			this.deferred = new GcDeferred(until, 'budget', [
				...new Set<GcBudget>([...this.budgets, 'writes'])
			]);
			throw this.deferred;
		}
	}

	check(): void {
		if (this.deferred) throw this.deferred;
	}

	checkDeadline(): void {
		this.check();
		if (this.background && Date.now() >= this.deadline) this.yield(Date.now());
	}

	/** Explicit safe boundary, including inside a larger work unit. */
	checkpoint(): void {
		this.checkDeadline();
		if (this.background && this.resumeAt > Date.now()) this.yield();
	}

	yield(until = this.resumeAt): never {
		this.deferred = new GcDeferred(Math.max(Date.now(), until), 'budget', this.budgets);
		throw this.deferred;
	}

	async workUnit<T>(work: () => Promise<T>): Promise<T> {
		await this.run(async () => undefined, 0);
		this.workDepth++;
		try {
			return await work();
		} finally {
			this.workDepth--;
		}
	}

	/** Serialize even Promise.all callers, so they cannot all spend the same budget. */
	run<T>(op: () => Promise<T>, statements = 1): Promise<T> {
		const result = this.tail.then(async () => {
			this.check();
			if (this.workDepth === 0) this.checkDeadline();
			const delay = this.workDepth === 0 ? this.delay() : 0;
			if (delay > 0) {
				if (this.background) this.yield(Date.now() + delay);
				this.totals.waitMs += delay;
				await sleep(delay);
			}
			// Pause only between work units. A GC minute tick should not
			// abandon its cursor or interrupt the middle of a deletion.
			const pause = this.pauseUntil - Date.now();
			if (this.background && !this.workDepth && pause > 0) {
				if (Date.now() + pause >= this.deadline) this.yield(this.pauseUntil);
				await sleep(pause);
				this.totals.pressureWaitMs += pause;
				this.totals.waitMs += pause;
				this.checkDeadline();
			}
			this.totals.statements += statements;
			try {
				const before = Date.now(),
					beforeSql = this.totals.sqlMs;
				const value = await op();
				for (const item of Array.isArray(value) ? value : [value]) {
					const meta = item?.meta ?? item;
					const ms = Number(meta?.timings?.sql_duration_ms ?? meta?.duration ?? 0);
					const written = Number(meta?.rows_written ?? 0);
					if (ms > 0 || written > 0) this.recent.push({ at: Date.now(), ms, written });
					this.totals.sqlMs += ms;
					this.totals.rowsRead += Number(meta?.rows_read ?? 0);
					this.totals.rowsWritten += Number(meta?.rows_written ?? 0);
				}
				const wall = Date.now() - before;
				this.totals.wallMs += wall;
				if (this.background && statements && wall - (this.totals.sqlMs - beforeSql) >= 500) {
					if (Date.now() - this.lastSlow < 3000) this.pauseUntil = Date.now() + 250;
					this.lastSlow = Date.now();
				}
				return value;
			} catch (error) {
				noteD1Overload(error);
				if (isGcResourceError(error)) {
					const delay = gcResourceDelayMs();
					if (this.background) {
						this.deferred = new GcDeferred(Date.now() + delay, 'resources');
						throw this.deferred;
					}
					this.totals.waitMs += delay;
					await sleep(delay);
				}
				throw error;
			}
		});
		this.tail = result.catch(() => {});
		return result;
	}
}

/** Account first() through all() so D1's SQL time and row counts are retained.
 * Unwrap statements before batch(): the native binding requires its own
 * statement objects. Sessions share this invocation's budget. */
export function pacedGcDatabase(db: D1Database, pacer: GcPacer): D1Database {
	const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
	const wrap = (source: D1Database): D1Database => {
		const proxy = new Proxy(source, {
			get(target, key) {
				if (key === 'prepare') return (sql: string) => statement(target.prepare(sql));
				if (key === 'batch')
					return (items: D1PreparedStatement[]) =>
						pacer.run(() => target.batch(items.map((s) => originals.get(s) ?? s)), items.length);
				if (key === 'exec') return (sql: string) => pacer.run(() => target.exec(sql));
				if (key === 'withSession' && typeof target.withSession === 'function')
					return (...args: Parameters<D1Database['withSession']>) =>
						wrap(target.withSession(...args) as unknown as D1Database);
				const value = Reflect.get(target, key);
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
		pacers.set(proxy, pacer);
		return proxy;
	};
	const statement = (source: D1PreparedStatement): D1PreparedStatement => {
		const proxy = new Proxy(source, {
			get(target, key) {
				if (key === 'bind') return (...args: unknown[]) => statement(target.bind(...args));
				if (key === 'first')
					return async (column?: string) => {
						const { results } = await pacer.run(() => target.all<Record<string, unknown>>());
						const row = results[0];
						if (!row) return null;
						if (column === undefined) return row;
						if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: ${column}`);
						return row[column];
					};
				const value = Reflect.get(target, key);
				return typeof value === 'function'
					? (...args: unknown[]) => pacer.run(() => value.apply(target, args))
					: value;
			}
		});
		originals.set(proxy, source);
		return proxy;
	};
	return wrap(db);
}

/** Pace before selecting victims, then commit their deletion receipts without
 * an artificial sleep while holding a reachability result. A single graph
 * walk/mutation can exceed the soft budget; the next unit then yields. */
export function gcWorkUnit<T>(db: D1Database, work: () => Promise<T>): Promise<T> {
	return pacers.get(db)?.workUnit(work) ?? work();
}

export function gcCheckpoint(db: D1Database): void {
	pacers.get(db)?.checkpoint();
}

export function gcCheckDeadline(db: D1Database): void {
	pacers.get(db)?.checkDeadline();
}

export function gcRemainingWriteBudget(db: D1Database): number {
	return pacers.get(db)?.remainingWriteBudget() ?? GC_WRITE_BUDGET_ROWS;
}

export function gcYieldWrites(db: D1Database): void {
	pacers.get(db)?.yieldWrites();
}
