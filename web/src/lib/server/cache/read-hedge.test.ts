import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import type { ExecutionContext } from './platform';
let hedge: typeof import('./read-hedge').hedgedReplicaRead;
beforeEach(async () => {
	vi.resetModules();
	hedge = (await import('./read-hedge')).hedgedReplicaRead;
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}
function source() {
	const replica = {} as D1Database;
	const primary = {} as D1Database;
	const withSession = vi.fn((constraint: string) =>
		constraint === 'first-primary' ? primary : replica
	);
	const db = { withSession } as unknown as D1Database;
	const tasks: Promise<unknown>[] = [];
	const ctx = { waitUntil: (task: Promise<unknown>) => void tasks.push(task) } as ExecutionContext;
	return { db, replica, primary, ctx, tasks, withSession };
}

it('returns a fast empty replica result without a primary read or background work', async () => {
	const { db, ctx, withSession, tasks } = source();
	expect(await hedge(db, ctx, async () => [])).toEqual([]);
	await vi.advanceTimersByTimeAsync(1000);
	expect(withSession.mock.calls).toEqual([['first-unconstrained']]);
	expect(tasks).toEqual([]);
});

it('lets a fast primary beat a stalled replica and keeps the loser in the originating request', async () => {
	const { db, ctx, primary, tasks, withSession } = source();
	const stalled = deferred<string>();
	const result = hedge(db, ctx, async (session) =>
		session === primary ? 'current' : stalled.promise
	);
	await vi.advanceTimersByTimeAsync(499);
	expect(withSession).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(await result).toBe('current');
	expect(withSession).toHaveBeenCalledWith('first-primary');
	expect(tasks).toHaveLength(1);
	stalled.resolve('older');
	await Promise.all(tasks);
});

it('still accepts the replica when a primary hedge fails', async () => {
	const { db, ctx, primary, tasks } = source();
	const pending = deferred<string>();
	const result = hedge(db, ctx, async (session) => {
		if (session === primary) throw new Error('primary unavailable');
		return pending.promise;
	});
	await vi.advanceTimersByTimeAsync(500);
	pending.resolve('replica');
	expect(await result).toBe('replica');
	await Promise.all(tasks);
});

it('caps concurrent hedges and their start rate without sharing request promises', async () => {
	const { db, ctx, primary, tasks, withSession } = source();
	const replicaA = deferred<string>(),
		replicaB = deferred<string>(),
		primaryA = deferred<string>();
	const a = hedge(db, ctx, (session) =>
		session === primary ? primaryA.promise : replicaA.promise
	);
	const b = hedge(db, ctx, () => replicaB.promise);
	await vi.advanceTimersByTimeAsync(500);
	expect(
		withSession.mock.calls.filter(([constraint]) => constraint === 'first-primary')
	).toHaveLength(1);
	primaryA.resolve('primary A');
	replicaA.resolve('replica A');
	replicaB.resolve('replica B');
	await Promise.all([a, b, ...tasks]);
	const replicaC = deferred<string>();
	const c = hedge(db, ctx, () => replicaC.promise);
	await vi.advanceTimersByTimeAsync(500);
	expect(
		withSession.mock.calls.filter(([constraint]) => constraint === 'first-primary')
	).toHaveLength(1);
	replicaC.resolve('replica C');
	await c;
});

it('does not turn query errors into fallback results', async () => {
	const { db, ctx, withSession } = source();
	await expect(
		hedge(db, ctx, async () => {
			throw new Error('no such column');
		})
	).rejects.toThrow('no such column');
	expect(withSession).toHaveBeenCalledTimes(1);
});

it('recovers an abandoned lease without letting its late completion clear a newer lease', async () => {
	const { db, ctx, primary, tasks, withSession } = source();
	const replicaA = deferred<string>(),
		primaryA = deferred<string>();
	const a = hedge(db, ctx, (session) =>
		session === primary ? primaryA.promise : replicaA.promise
	);
	await vi.advanceTimersByTimeAsync(500);
	replicaA.resolve('replica A');
	await a;
	// The primary's request can disappear before finally runs in Workers.
	await vi.advanceTimersByTimeAsync(60_000);
	const replicaB = deferred<string>(),
		primaryB = deferred<string>();
	const b = hedge(db, ctx, (session) =>
		session === primary ? primaryB.promise : replicaB.promise
	);
	await vi.advanceTimersByTimeAsync(500);
	expect(
		withSession.mock.calls.filter(([constraint]) => constraint === 'first-primary')
	).toHaveLength(2);
	primaryA.resolve('late primary A');
	await Promise.resolve();
	await vi.advanceTimersByTimeAsync(1_000);
	const replicaC = deferred<string>();
	const c = hedge(db, ctx, () => replicaC.promise);
	await vi.advanceTimersByTimeAsync(500);
	expect(
		withSession.mock.calls.filter(([constraint]) => constraint === 'first-primary')
	).toHaveLength(2);
	primaryB.resolve('primary B');
	replicaB.resolve('replica B');
	replicaC.resolve('replica C');
	await Promise.all([b, c, ...tasks]);
});

it('preserves the original transient error when neither source succeeds', async () => {
	const { db, ctx, tasks } = source();
	const failure = new Error('D1_ERROR: Replica disconnected from primary');
	await expect(
		hedge(db, ctx, async () => {
			throw failure;
		})
	).rejects.toBe(failure);
	await Promise.all(tasks);
});

it('rescues a second stalled read sooner after a fast primary win', async () => {
	const { db, ctx, primary, tasks, withSession } = source();
	const aReplica = deferred<string>();
	const bReplica = deferred<string>();
	const starts: number[] = [];
	const read = (pending: Promise<string>) => (session: D1Database) => {
		if (session !== primary) return pending;
		starts.push(Date.now());
		return Promise.resolve('primary');
	};
	const a = hedge(db, ctx, read(aReplica.promise));
	const b = hedge(db, ctx, read(bReplica.promise));
	await vi.advanceTimersByTimeAsync(500);
	expect(await a).toBe('primary');
	expect(starts).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(249);
	expect(starts).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(51);
	expect(await b).toBe('primary');
	expect(starts).toHaveLength(2);
	expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(250);
	expect(withSession.mock.calls.filter(([c]) => c === 'first-unconstrained')).toHaveLength(2);
	aReplica.resolve('late A');
	bReplica.resolve('late B');
	await Promise.all(tasks);
});

it('returns a replica that finishes while waiting for admission without starting an unnecessary hedge', async () => {
	const { db, ctx, primary, tasks } = source();
	const aReplica = deferred<string>();
	const bReplica = deferred<string>();
	const primaryRead = vi.fn(async () => 'primary');
	const a = hedge(db, ctx, (s) => (s === primary ? primaryRead() : aReplica.promise));
	const b = hedge(db, ctx, (s) => (s === primary ? primaryRead() : bReplica.promise));
	await vi.advanceTimersByTimeAsync(500);
	expect(await a).toBe('primary');
	await vi.advanceTimersByTimeAsync(100);
	bReplica.resolve('replica');
	expect(await b).toBe('replica');
	await vi.advanceTimersByTimeAsync(2000);
	expect(primaryRead).toHaveBeenCalledOnce();
	aReplica.resolve('late');
	await Promise.all(tasks);
});

it('does not delay or spin on a transient replica failure while the primary budget is occupied', async () => {
	const { db, ctx, primary, tasks } = source();
	const pending = deferred<string>();
	const aReplica = deferred<string>();
	const a = hedge(db, ctx, (s) => (s === primary ? pending.promise : aReplica.promise));
	await vi.advanceTimersByTimeAsync(500);
	const failure = new Error('D1_ERROR: Replica disconnected from primary');
	await expect(
		hedge(db, ctx, async () => {
			throw failure;
		})
	).rejects.toBe(failure);
	pending.resolve('primary');
	aReplica.resolve('replica');
	await Promise.all([a, ...tasks]);
});

it('bounds fast primary starts to four per second during a healthy burst', async () => {
	const { db, ctx, primary, tasks } = source();
	const replicas = Array.from({ length: 8 }, () => deferred<string>());
	const starts: number[] = [];
	const reads = replicas.map((replica) =>
		hedge(db, ctx, async (session) => {
			if (session !== primary) return replica.promise;
			starts.push(Date.now());
			return 'primary';
		})
	);
	await vi.advanceTimersByTimeAsync(3600);
	expect(starts).toHaveLength(8);
	for (let i = 1; i < starts.length; i++)
		expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(250);
	for (const replica of replicas) replica.resolve('replica');
	await Promise.all([...reads, ...tasks]);
	expect(vi.getTimerCount()).toBe(0);
});

it('defers speculative primary reads after an overload, while still accepting a healthy replica', async () => {
	const { noteD1Overload } = await import('./d1-pressure');
	const { db, ctx, primary, tasks } = source();
	noteD1Overload(new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.'));
	const replica = deferred<string>();
	const primaryRead = vi.fn(async () => 'primary');
	const result = hedge(db, ctx, (s) => (s === primary ? primaryRead() : replica.promise));
	await vi.advanceTimersByTimeAsync(1_000);
	expect(primaryRead).not.toHaveBeenCalled();
	replica.resolve('replica');
	expect(await result).toBe('replica');
	expect(tasks).toHaveLength(0);
});

it('resumes bounded speculation after the last overload cooldown expires', async () => {
	const { noteD1Overload } = await import('./d1-pressure');
	const { db, ctx, primary, tasks } = source();
	noteD1Overload(new Error('D1 DB is overloaded'));
	const replica = deferred<string>();
	const primaryRead = vi.fn(async () => 'primary');
	const result = hedge(db, ctx, (s) => (s === primary ? primaryRead() : replica.promise));
	await vi.advanceTimersByTimeAsync(1_000);
	// A recovered retry elsewhere can report fresh pressure while this read waits.
	noteD1Overload(new Error('Requests queued for too long'));
	await vi.advanceTimersByTimeAsync(1_999);
	expect(primaryRead).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(300);
	expect(await result).toBe('primary');
	expect(primaryRead).toHaveBeenCalledOnce();
	replica.resolve('late replica');
	await Promise.all(tasks);
});

it('delays overload-driven primary failover until pressure backoff expires', async () => {
	const log = vi.spyOn(console, 'log');
	const { noteD1Overload } = await import('./d1-pressure');
	noteD1Overload(new Error('D1 DB is overloaded'));
	const { db, ctx, primary, tasks, withSession } = source();
	const result = hedge(db, ctx, async (session) => {
		if (session !== primary) throw new Error('D1 DB is overloaded. Requests queued for too long.');
		return 'recovered';
	});
	await vi.advanceTimersByTimeAsync(1_999);
	expect(withSession.mock.calls.filter(([c]) => c === 'first-primary')).toHaveLength(0);
	await vi.advanceTimersByTimeAsync(300);
	expect(await result).toBe('recovered');
	await Promise.all(tasks);
	expect(log.mock.calls.map(([entry]) => JSON.parse(String(entry)))).toContainEqual(
		expect.objectContaining({
			event: 'nimbus.d1_hedge',
			reason: 'error',
			replicaOverloaded: true,
			winner: 'primary'
		})
	);
});

it('observes overload on a retry that succeeds before the hedge timer', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const { withD1Retry } = await import('./db');
	const { d1OverloadDelay } = await import('./d1-pressure');
	const run = vi
		.fn()
		.mockRejectedValueOnce(new Error('Requests queued for too long'))
		.mockResolvedValue('recovered');
	const result = withD1Retry(run);
	await vi.advanceTimersByTimeAsync(250);
	expect(await result).toBe('recovered');
	expect(d1OverloadDelay()).toBe(1_750);
});

it.each(['Network connection lost.', 'internal error; reference = abc123'])(
	'still fails over promptly on %s while other reads report overload',
	async (message) => {
		const { noteD1Overload } = await import('./d1-pressure');
		noteD1Overload(new Error('D1 DB is overloaded'));
		const { db, ctx, primary, tasks } = source();
		expect(
			await hedge(db, ctx, async (session) => {
				if (session !== primary) throw new Error(`D1_ERROR: ${message}`);
				return 'primary';
			})
		).toBe('primary');
		await Promise.all(tasks);
	}
);

it('bounds an overload failure waiting behind continuously renewed pressure', async () => {
	const { noteD1Overload } = await import('./d1-pressure');
	const { db, ctx, withSession } = source();
	const error = new Error('D1 DB is overloaded');
	noteD1Overload(error);
	const result = hedge(db, ctx, async () => {
		throw error;
	});
	const failed = expect(result).rejects.toBe(error);
	for (let i = 0; i < 10; i++) {
		noteD1Overload(error);
		await vi.advanceTimersByTimeAsync(500);
	}
	await failed;
	expect(withSession.mock.calls.filter(([c]) => c === 'first-primary')).toHaveLength(0);
	expect(vi.getTimerCount()).toBe(0);
});

it('shares two retries across replica and primary instead of retrying both independently', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const { withD1Retry } = await import('./db');
	const { db, ctx, primary, tasks } = source();
	const error = new Error('D1 DB is overloaded. Requests queued for too long.');
	const attempts: D1Database[] = [];
	const result = hedge(db, ctx, (session) =>
		withD1Retry(async () => {
			attempts.push(session);
			throw error;
		})
	);
	const failed = expect(result).rejects.toBe(error);
	await vi.advanceTimersByTimeAsync(5_000);
	await failed;
	await Promise.all(tasks);
	expect(attempts).toHaveLength(4);
	expect(attempts.filter((s) => s === primary)).toHaveLength(1);
});

it('does not retry a losing replica after a primary response has succeeded', async () => {
	const { withD1Retry } = await import('./db');
	const { db, ctx, primary, tasks } = source();
	const replica = deferred<string>();
	const run = vi.fn(() => replica.promise);
	const result = hedge(db, ctx, (session) =>
		session === primary ? Promise.resolve('primary') : withD1Retry(run)
	);
	await vi.advanceTimersByTimeAsync(500);
	expect(await result).toBe('primary');
	replica.reject(new Error('D1_ERROR: Network connection lost.'));
	await Promise.all(tasks);
	await vi.advanceTimersByTimeAsync(2_000);
	expect(run).toHaveBeenCalledOnce();
});

it.each(['synchronous', 'asynchronous'])(
	'notes overload on the final %s attempt without retrying it',
	async (mode) => {
		const { withD1Retry } = await import('./db');
		const { d1OverloadDelay } = await import('./d1-pressure');
		const error = new Error('D1 DB is overloaded. Requests queued for too long.');
		const run = vi.fn((): Promise<string> => {
			if (mode === 'synchronous') throw error;
			return Promise.reject(error);
		});
		await expect(withD1Retry(run, 1)).rejects.toBe(error);
		expect(run).toHaveBeenCalledOnce();
		expect(d1OverloadDelay()).toBe(2_000);
	}
);

it('keeps one active primary and the one-second spacing when primaries are slow', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const { db, ctx, primary, tasks } = source();
	const replicas = Array.from({ length: 6 }, () => deferred<string>());
	let active = 0,
		maxActive = 0;
	const starts: number[] = [];
	const results = replicas.map((replica) =>
		hedge(db, ctx, async (session) => {
			if (session !== primary) return replica.promise;
			starts.push(Date.now());
			maxActive = Math.max(maxActive, ++active);
			await new Promise((r) => setTimeout(r, 200));
			active--;
			return 'primary';
		})
	);
	await vi.advanceTimersByTimeAsync(3600);
	expect(starts).toHaveLength(4);
	expect(maxActive).toBe(1);
	for (let i = 1; i < starts.length; i++)
		expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(1000);
	for (const replica of replicas) replica.resolve('replica');
	await vi.advanceTimersByTimeAsync(200);
	await Promise.all([...results, ...tasks]);
	expect(vi.getTimerCount()).toBe(0);
});
it('does not accelerate after a fast primary that loses to its replica', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const { db, ctx, primary, tasks } = source();
	const aReplica = deferred<string>(),
		aPrimary = deferred<string>(),
		bReplica = deferred<string>();
	const starts: number[] = [];
	const a = hedge(db, ctx, (s) =>
		s === primary ? (starts.push(Date.now()), aPrimary.promise) : aReplica.promise
	);
	await vi.advanceTimersByTimeAsync(500);
	await vi.advanceTimersByTimeAsync(10);
	aReplica.resolve('replica');
	await a;
	await vi.advanceTimersByTimeAsync(21);
	aPrimary.resolve('late primary');
	await vi.advanceTimersByTimeAsync(0);
	const b = hedge(db, ctx, async (s) => {
		if (s !== primary) return bReplica.promise;
		starts.push(Date.now());
		return 'primary';
	});
	await vi.advanceTimersByTimeAsync(968);
	expect(starts).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(await b).toBe('primary');
	expect(starts[1] - starts[0]).toBe(1000);
	bReplica.resolve('late');
	await Promise.all(tasks);
});
it('does not accelerate an overload-driven recovery even when its primary succeeds quickly', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const { noteD1Overload } = await import('./d1-pressure');
	const { db, ctx, primary, tasks } = source();
	const starts: number[] = [];
	const error = new Error(
		'D1_ERROR: Your account is generating too much load on D1 DBs. Please back off and try again later.'
	);
	noteD1Overload(error);
	const a = hedge(db, ctx, async (s) => {
		if (s !== primary) throw error;
		starts.push(Date.now());
		return 'primary';
	});
	await vi.advanceTimersByTimeAsync(2000);
	expect(await a).toBe('primary');
	const replica = deferred<string>();
	const b = hedge(db, ctx, async (s) => {
		if (s !== primary) return replica.promise;
		starts.push(Date.now());
		return 'primary';
	});
	await vi.advanceTimersByTimeAsync(999);
	expect(starts).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(await b).toBe('primary');
	expect(starts[1] - starts[0]).toBe(1000);
	replica.resolve('late');
	await Promise.all(tasks);
});
it('shortens a six-read replica stall while retaining a single active primary', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const log = vi.spyOn(console, 'log');
	const { db, ctx, primary, tasks } = source();
	const began = Date.now();
	let active = 0,
		maxActive = 0;
	const starts: number[] = [],
		finished: number[] = [];
	const results = Array.from({ length: 6 }, () =>
		hedge(db, ctx, async (s) => {
			if (s !== primary) {
				await new Promise((r) => setTimeout(r, 2500));
				return 'replica';
			}
			starts.push(Date.now() - began);
			maxActive = Math.max(maxActive, ++active);
			await new Promise((r) => setTimeout(r, 31));
			active--;
			return 'primary';
		}).then((result) => {
			finished.push(Date.now() - began);
			return result;
		})
	);
	await vi.advanceTimersByTimeAsync(2000);
	expect(finished).toHaveLength(6);
	expect(maxActive).toBe(1);
	expect(starts).toEqual([500, 750, 1000, 1250, 1500, 1750]);
	expect(Math.max(...finished)).toBe(1781);
	await vi.advanceTimersByTimeAsync(500);
	expect(await Promise.all(results)).toEqual(Array(6).fill('primary'));
	await Promise.all(tasks);
	expect(log.mock.calls.map(([entry]) => JSON.parse(String(entry)))).toContainEqual(
		expect.objectContaining({
			event: 'nimbus.d1_hedge',
			winner: 'primary',
			primaryMs: 31,
			admissionMs: 1250,
			hedgeAfterMs: 1750
		})
	);
});

it('new account pressure overrides the faster admission earned by an earlier primary win', async () => {
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const { noteD1Overload } = await import('./d1-pressure');
	const { db, ctx, primary, tasks } = source();
	const aReplica = deferred<string>(),
		bReplica = deferred<string>();
	const starts: number[] = [];
	const read = (replica: Promise<string>) => async (session: D1Database) => {
		if (session !== primary) return replica;
		starts.push(Date.now());
		return 'primary';
	};
	const a = hedge(db, ctx, read(aReplica.promise));
	await vi.advanceTimersByTimeAsync(500);
	expect(await a).toBe('primary');
	noteD1Overload(
		new Error(
			'D1_ERROR: Your account is generating too much load on D1 DBs. Please back off and try again later.'
		)
	);
	const b = hedge(db, ctx, read(bReplica.promise));
	await vi.advanceTimersByTimeAsync(1999);
	expect(starts).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(await b).toBe('primary');
	expect(starts[1] - starts[0]).toBe(2000);
	aReplica.resolve('late A');
	bReplica.resolve('late B');
	await Promise.all(tasks);
});

it('does not send an exhausted resource-window read to the primary', async () => {
	const { db, ctx, withSession } = source();
	const { withD1Retry } = await import('./db');
	const failure = new Error(
		'D1 DB is overloaded. Too many resources consumed within a 10 second window.'
	);
	const query = vi.fn().mockRejectedValue(failure);
	const failed = expect(hedge(db, ctx, () => withD1Retry(query))).rejects.toBe(failure);
	await vi.advanceTimersByTimeAsync(5000);
	await failed;
	expect(query).toHaveBeenCalledTimes(2);
	expect(withSession).toHaveBeenCalledTimes(1);
});

it('backs off after consecutive losses, preserves failover and probes again', async () => {
	const { db, ctx, primary, withSession } = source();
	for (let i = 0; i < 2; i++) {
		const pending = deferred<string>();
		const value = hedge(db, ctx, async (session) => {
			if (session === primary) throw new Error('primary unavailable');
			return pending.promise;
		});
		await vi.advanceTimersByTimeAsync(550);
		pending.resolve('ok');
		expect(await value).toBe('ok');
		await vi.advanceTimersByTimeAsync(1000);
	}
	const pending = deferred<string>();
	const value = hedge(db, ctx, async (session) =>
		session === primary ? 'probe' : pending.promise
	);
	await vi.advanceTimersByTimeAsync(1000);
	expect(withSession.mock.calls.filter(([x]) => x === 'first-primary')).toHaveLength(2);
	expect(
		await hedge(db, ctx, async (session) => {
			if (session === primary) return 'failover';
			throw new Error('D1_ERROR: Network connection lost.');
		})
	).toBe('failover');
	await vi.advanceTimersByTimeAsync(3200);
	expect(await value).toBe('probe');
	pending.resolve('late');
});

it('counts primary failures before either slow replica settles and permits a stalled probe', async () => {
	const { db, ctx, primary, withSession } = source();
	const slow = deferred<string>();
	const read = async (s: D1Database) => {
		if (s === primary) throw new Error('failed primary');
		return slow.promise;
	};
	const a = hedge(db, ctx, read);
	await vi.advanceTimersByTimeAsync(1100);
	const b = hedge(db, ctx, read);
	await vi.advanceTimersByTimeAsync(1100);
	const probe = hedge(db, ctx, async (s) => (s === primary ? 'probe' : slow.promise));
	await vi.advanceTimersByTimeAsync(1700);
	expect(withSession.mock.calls.filter(([x]) => x === 'first-primary')).toHaveLength(2);
	await vi.advanceTimersByTimeAsync(100);
	expect(await probe).toBe('probe');
	slow.resolve('done');
	await Promise.all([a, b]);
});

it('forgets old losses and counts simultaneous failures', async () => {
	const { db, ctx, primary } = source();
	const fail = async () => {
		const pending = deferred<string>();
		const result = expect(
			hedge(db, ctx, async (s) => {
				if (s === primary) throw new Error('failed');
				return pending.promise;
			})
		).rejects.toThrow('replica');
		await vi.advanceTimersByTimeAsync(501);
		pending.reject(new Error('replica'));
		await result;
	};
	await fail();
	await vi.advanceTimersByTimeAsync(31000);
	await fail();
	await vi.advanceTimersByTimeAsync(1100);
	const slow = deferred<string>();
	const probe = hedge(db, ctx, async (s) => (s === primary ? 'probe' : slow.promise));
	await vi.advanceTimersByTimeAsync(500);
	expect(await probe).toBe('probe');
	slow.resolve('done');
});

it('stops a waiting hedge when another batch attempt completes', async () => {
	const { ReadRetryBudget } = await import('./d1-read-budget');
	const { db, ctx, withSession } = source();
	const budget = new ReadRetryBudget();
	const replica = deferred<string>();
	const result = expect(budget.run(() => hedge(db, ctx, () => replica.promise))).rejects.toThrow(
		'Read group already completed'
	);
	await vi.advanceTimersByTimeAsync(499);
	budget.close();
	await vi.advanceTimersByTimeAsync(1);
	await result;
	expect(withSession).toHaveBeenCalledTimes(1);
	replica.resolve('late');
});
