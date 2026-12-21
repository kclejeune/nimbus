import { afterEach, expect, it, vi } from 'vitest';
import { memoryBucket, testDatabase } from './test-db';
vi.mock('./compression', async () => (await import('./test-db')).fakeCompression());
import { continueScheduledGc, runGc, queueGc, readGcOperation } from './gc';
import { clearUpstreamsMemo } from './missing-paths';

const fixtures: ReturnType<typeof testDatabase>[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	clearUpstreamsMemo();
	for (const f of fixtures.splice(0)) f.sqlite.close();
});
function fixture(objects = 1) {
	const f = testDatabase({ admin: true });
	fixtures.push(f);
	const old = new Date(Date.now() - 30 * 86400_000).toISOString();
	f.sqlite
		.prepare(
			"INSERT INTO cache(id,name,keypair,retention_period,created_at) VALUES(1,'fixture','unused',1,?)"
		)
		.run(old);
	f.sqlite
		.prepare("INSERT INTO nar(id,state,nar_hash,nar_size,created_at) VALUES(1,'V','nar',1,?)")
		.run(old);
	for (let i = 1; i <= objects; i++)
		f.sqlite
			.prepare(
				'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,created_at) VALUES(?,1,1,?,?,?)'
			)
			.run(
				i,
				String(i).padStart(32, '0'),
				'/nix/store/' + String(i).padStart(32, '0') + '-fixture',
				old
			);
	const env = {
		ATTIC_DB: f.db,
		CACHE_BUCKET: memoryBucket().bucket
	} as unknown as App.Platform['env'];
	const job = () => {
		const r = f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_job'").get();
		return r ? JSON.parse(String(r.value)) : null;
	};
	const count = (table: string) => f.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;
	return { ...f, env, job, count };
}

it('an idle continuation only reads its checkpoint and never starts maintenance', async () => {
	const f = fixture();
	const before = f.totalChanges();
	await continueScheduledGc(f.env);
	expect(f.totalChanges()).toBe(before);
	expect(f.count('object')).toBe(1);
});

it('persists reference windows and resumes without replaying completed sync', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
	const f = fixture(120);
	const batch = f.db.batch.bind(f.db);
	const spy = vi.spyOn(f.db, 'batch').mockImplementation(async (stmts) => {
		const rows = await batch(stmts);
		rows[0].meta.duration = 1_100;
		return rows;
	});
	await continueScheduledGc(f.env, undefined, true);
	expect(f.job().phase).toBe(0);
	expect(
		Number(
			f.sqlite.prepare("SELECT value FROM server_config WHERE key='ref_sync_watermark'").get()!
				.value
		)
	).toBe(50);
	spy.mockRestore();
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(f.count('object')).toBe(0);
	expect(
		f.sqlite.prepare("SELECT value FROM server_config WHERE key='ref_sync_watermark'").get()!.value
	).toBe('120');
});

it.each([0, 4])(
	'checkpoints a fast reference write burst in phase %i before any graph deletion, then resumes safely',
	async (phase) => {
		vi.useFakeTimers();
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const f = fixture(20);
		const refs = JSON.stringify(
			Array.from({ length: 100 }, (_, i) => `${String(i + 100).padStart(32, '0')}-dependency`)
		);
		f.sqlite.prepare('UPDATE object SET refs=?').run(refs);
		const batch = f.db.batch.bind(f.db);
		vi.spyOn(f.db, 'batch').mockImplementation(async (statements) => {
			const rows = await batch(statements);
			// Fast SQL still needs a write limit; retain the actual row counts.
			for (const row of rows) {
				row.meta.duration = 0.01;
				row.meta.timings = { sql_duration_ms: 0.01 };
				row.meta.rows_written = row.meta.changes;
			}
			return rows;
		});
		if (phase > 0) {
			await queueGc(f.env);
			f.sqlite
				.prepare("UPDATE server_config SET value=json_set(value,'$.phase',?) WHERE key='gc_job'")
				.run(phase);
		}
		await continueScheduledGc(f.env, undefined, true);
		expect(f.job().phase).toBe(phase);
		expect(f.count('object')).toBe(20);
		const watermark = Number(
			f.sqlite.prepare("SELECT value FROM server_config WHERE key='ref_sync_watermark'").get()!
				.value
		);
		expect(watermark).toBeGreaterThan(0);
		expect(watermark).toBeLessThan(20);
		expect(f.count('object_ref')).toBe(watermark * 100);
		expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
			expect.objectContaining({
				event: phase === 0 ? 'nimbus.gc.phase' : 'nimbus.gc.deferred',
				budgets: ['writes']
			})
		);
		for (let i = 0; f.job() && i < 25; i++) {
			vi.advanceTimersByTime(60_000);
			await continueScheduledGc(f.env);
		}
		expect(f.job()).toBeNull();
		expect(f.count('object')).toBe(0);
	}
);

it.each(['sql', 'writes', 'deadline'] as const)(
	'logs a %s yield between completed phases',
	async (budget) => {
		vi.useFakeTimers();
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const f = fixture();
		await queueGc(f.env);
		f.sqlite.exec("UPDATE server_config SET value=json_set(value,'$.phase',9) WHERE key='gc_job'");
		const prepare = f.db.prepare.bind(f.db);
		vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
			const stmt = prepare(sql);
			if (sql.startsWith('DELETE FROM device_auth')) {
				const run = stmt.run.bind(stmt);
				stmt.run = async <T>() => {
					const result = await run<T>();
					result.meta.duration = budget === 'sql' ? 1_000 : 0;
					result.meta.rows_written = budget === 'writes' ? 1_000 : 0;
					if (budget === 'deadline') vi.advanceTimersByTime(21_000);
					return result;
				};
			}
			return stmt;
		});
		await continueScheduledGc(f.env);
		expect(f.job().phase).toBe(10);
		expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
			expect.objectContaining({
				event: 'nimbus.gc.phase',
				phase: 'tokens',
				complete: true,
				yielded: true,
				budgets: [budget]
			})
		);
	}
);

it('persists upstream-prune progress on write pressure and resumes later phases', async () => {
	vi.useFakeTimers();
	vi.spyOn(console, 'log').mockImplementation(() => {});
	const f = fixture();
	f.sqlite.exec(
		"INSERT INTO upstream(id,url,public_key,ttl,created_at) VALUES(1,'https://upstream.test','key',86400,'2026-01-01')"
	);
	const insert = f.sqlite.prepare('INSERT INTO upstream_check VALUES(1,?,0,?)');
	for (let i = 0; i < 600; i++)
		insert.run(String(i).padStart(32, '0'), new Date(Date.now() - 3 * 86400_000).toISOString());
	await queueGc(f.env);
	f.sqlite.exec("UPDATE server_config SET value=json_set(value,'$.phase',10) WHERE key='gc_job'");
	const prepare = f.db.prepare.bind(f.db);
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.startsWith('DELETE FROM upstream_check')) {
			const run = stmt.run.bind(stmt);
			stmt.run = async <T>() => {
				const result = await run<T>();
				result.meta.rows_written = result.meta.changes * 3;
				return result;
			};
		}
		return stmt;
	});
	await continueScheduledGc(f.env);
	expect(f.job()).toMatchObject({ phase: 10, upstreamPrune: { after: { upstream_id: 1 } } });
	expect(f.count('upstream_check')).toBeGreaterThan(0);
	expect(f.count('upstream_check')).toBeLessThan(600);
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(f.count('upstream_check')).toBe(0);
	expect(await readGcOperation(f.db)).toMatchObject({ state: 'complete' });
});

it('retains committed deletion receipts when a later phase fails and resumes that phase', async () => {
	const f = fixture();
	const prepare = f.db.prepare.bind(f.db);
	const spy = vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes("key = 'global_max_bytes'"))
			stmt.all = vi.fn().mockRejectedValue(new Error('interrupted fixture'));
		return stmt;
	});
	await continueScheduledGc(f.env, undefined, true);
	expect(f.job().phase).toBe(5);
	expect(f.count('object')).toBe(0);
	const receipt = f.sqlite.prepare("SELECT * FROM path_purge WHERE state='deleted'").get()!;
	expect(JSON.parse(String(receipt.objects))).toMatchObject([
		{ id: 1, hash: '00000000000000000000000000000001', nar_hash: 'nar' }
	]);
	spy.mockRestore();
	f.sqlite.exec("UPDATE server_config SET value=json_set(value,'$.nextAt',0) WHERE key='gc_job'");
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(f.count('path_purge')).toBe(1);
});

it('rolls back the purge receipt if metadata deletion fails', async () => {
	const f = fixture();
	f.sqlite.exec(
		"CREATE TRIGGER fail_gc BEFORE DELETE ON object BEGIN SELECT RAISE(ABORT,'fixture failure'); END;"
	);
	await runGc(f.env, { integrityReport: false });
	expect(f.count('object')).toBe(1);
	expect(f.count('path_purge')).toBe(0);
});

it('backs off resource-window overload without issuing short retries', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
	const f = fixture();
	const batch = vi
		.spyOn(f.db, 'batch')
		.mockRejectedValue(
			new Error('D1 DB is overloaded. Too many resources consumed within a 10 second window')
		);
	const pending = continueScheduledGc(f.env, undefined, true);
	await vi.advanceTimersByTimeAsync(15_000);
	await pending;
	expect(batch).toHaveBeenCalledOnce();
	expect(f.job().phase).toBe(0);
	expect(f.job().nextAt).toBeGreaterThanOrEqual(new Date('2026-11-06T12:00:10Z').getTime());
	expect(
		f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_lock'").get()
	).toBeUndefined();
	batch.mockRestore();
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
});

it('does not delete a re-pushed object when a committed deletion response is lost', async () => {
	const f = fixture();
	const original = f.db.batch.bind(f.db);
	let lost = false;
	vi.spyOn(f.db, 'batch').mockImplementation(async (stmts) => {
		const rows = await original(stmts);
		if (!lost && f.count('object') === 0 && f.count('path_purge') === 1) {
			lost = true;
			f.sqlite
				.prepare(
					'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,created_at) VALUES(1,1,1,?,?,?)'
				)
				.run(
					'00000000000000000000000000000001',
					'/nix/store/00000000000000000000000000000001-fixture',
					new Date().toISOString()
				);
			throw new Error('D1_ERROR: Network connection lost.');
		}
		return rows;
	});
	await runGc(f.env, { integrityReport: false });
	expect(lost).toBe(true);
	expect(f.count('object')).toBe(1);
	expect(f.count('path_purge')).toBe(1);
	expect(f.sqlite.prepare('SELECT removed FROM path_purge').get()!.removed).toBe(1);
});

it('counts detached objects rather than the number of their purge tags', async () => {
	const f = fixture();
	f.sqlite.exec("UPDATE object SET detached_at='2026-01-01'");
	const stats = await runGc(f.env, { integrityReport: false });
	expect(stats.detached_objects_reaped).toBe(1);
	expect(f.count('object')).toBe(0);
});

it('checkpoints a completed cache before yielding and skips its graph on resume', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
	const f = fixture();
	// A second cache with no expired paths needs no deletion work.
	f.sqlite
		.prepare(
			"INSERT INTO cache(id,name,keypair,retention_period,created_at) VALUES(2,'second','k',1,?)"
		)
		.run(new Date().toISOString());
	const prepare = f.db.prepare.bind(f.db);
	const spy = vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.startsWith('WITH RECURSIVE candidate(id)') && sql.includes('o.id > ?3')) {
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				const r = await all<T>();
				r.meta.duration = 1_100;
				return r;
			};
		}
		return stmt;
	});
	await continueScheduledGc(f.env, undefined, true);
	expect(f.job()).toMatchObject({ phase: 4, cacheAfter: 1 });
	spy.mockRestore();
	vi.advanceTimersByTime(60_000);
	const queries: string[] = [];
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		queries.push(sql);
		return prepare(sql);
	});
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	// Cache 1 is not re-visited, and the empty second cache skips the recursive
	// closure CTE entirely after its candidate pre-check.
	expect(queries.filter((q) => q.startsWith('WITH RECURSIVE candidate(id)'))).toHaveLength(0);
	expect(
		queries.filter((q) =>
			q.includes('created_at < ?2 AND (last_accessed_at IS NULL OR last_accessed_at < ?2)')
		)
	).toHaveLength(1);
});

it.each([false, true])(
	'refreshes intervening uploads before resumed deletion (detached=%s)',
	async (detached) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
		const f = fixture();
		if (detached) f.sqlite.exec("UPDATE object SET detached_at='2026-01-01'");
		const batch = f.db.batch.bind(f.db);
		const slow = vi.spyOn(f.db, 'batch').mockImplementation(async (stmts) => {
			const results = await batch(stmts);
			results[0].meta.duration = 1_100;
			return results;
		});
		await continueScheduledGc(f.env, undefined, true);
		expect(f.job().phase).toBe(1);
		slow.mockRestore();
		const dependency = '00000000000000000000000000000001';
		f.sqlite
			.prepare(
				'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,refs,created_at) VALUES(2,1,1,?,?,?,?)'
			)
			.run(
				'00000000000000000000000000000002',
				'/nix/store/00000000000000000000000000000002-parent',
				JSON.stringify([dependency + '-fixture']),
				new Date().toISOString()
			);
		vi.advanceTimersByTime(60_000);
		await continueScheduledGc(f.env);
		expect(f.job()).toBeNull();
		expect(f.count('object')).toBe(2);
		expect(
			f.sqlite.prepare('SELECT child_id FROM object_ref WHERE object_id=2').get()!.child_id
		).toBe(1);
		expect(f.count('path_purge')).toBe(0);
	}
);

it('checkpoints 200 expensive roots across slices and eventually runs ANALYZE', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
	const f = fixture(200);
	const old = new Date(Date.now() - 86400_000).toISOString();
	for (let i = 1; i <= 200; i++)
		f.sqlite
			.prepare('INSERT INTO gc_root(cache_id,store_path_hash,created_at) VALUES(1,?,?)')
			.run(String(i).padStart(32, '0'), old);
	const prepare = f.db.prepare.bind(f.db);
	let computed = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.startsWith('WITH RECURSIVE cl(id)') && sql.includes('AS objects')) {
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				const r = await all<T>();
				computed++;
				r.meta.duration = 1_000;
				return r;
			};
		}
		return stmt;
	});
	const analyze = vi.spyOn(f.db, 'exec');
	await continueScheduledGc(f.env, undefined, true);
	expect(computed).toBe(1);
	expect(f.job().rootAfter).toBe(1);
	expect(vi.getTimerCount()).toBe(0);
	let slices = 1;
	while (f.job() && slices <= 205) {
		vi.advanceTimersByTime(60_000);
		await continueScheduledGc(f.env);
		expect(vi.getTimerCount()).toBe(0);
		slices++;
	}
	expect(f.job()).toBeNull();
	expect(computed).toBe(200);
	expect(
		f.sqlite.prepare('SELECT COUNT(*) AS n FROM gc_root WHERE stats_at IS NOT NULL').get()!.n
	).toBe(200);
	expect(analyze).toHaveBeenCalledWith('PRAGMA optimize');
});

it('checkpoints roots on the slice deadline even when SQL accounting is cheap', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
	const f = fixture(4);
	for (let i = 1; i <= 4; i++)
		f.sqlite
			.prepare('INSERT INTO gc_root(cache_id,store_path_hash,created_at) VALUES(1,?,?)')
			.run(String(i).padStart(32, '0'), new Date().toISOString());
	const prepare = f.db.prepare.bind(f.db);
	let computed = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.startsWith('WITH RECURSIVE cl(id)') && sql.includes('AS objects')) {
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				const r = await all<T>();
				computed++;
				vi.advanceTimersByTime(7_000);
				return r;
			};
		}
		return stmt;
	});
	await continueScheduledGc(f.env, undefined, true);
	expect(computed).toBe(3);
	expect(f.job().rootAfter).toBe(3);
	expect(
		f.sqlite.prepare('SELECT COUNT(*) AS n FROM gc_root WHERE stats_at IS NOT NULL').get()!.n
	).toBe(3);
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(computed).toBe(4);
	expect(f.job()).toBeNull();
});

it('checkpoints orphan preparation and bounded chunk batches without repeating their scans', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
	const f = fixture(0);
	const insert = f.sqlite.prepare(
		"INSERT INTO chunk(id,state,chunk_hash,chunk_size,remote_file,remote_file_id,created_at) VALUES(?,'V',?,1,?,?,?)"
	);
	for (let i = 1; i <= 1001; i++)
		insert.run(
			i,
			'hash-' + i,
			JSON.stringify({ key: 'chunk-' + i }),
			'chunk-' + i,
			new Date(Date.now() - 86400_000).toISOString()
		);
	const prepare = f.db.prepare.bind(f.db);
	let preparations = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		const preparation = sql.startsWith('UPDATE chunk SET holders_count');
		if (preparation || sql.startsWith("DELETE FROM chunk WHERE state='D'")) {
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				const r = await all<T>();
				if (preparation) preparations++;
				r.meta.duration = preparation || (r.meta.changes ?? 0) > 1 ? 1100 : 100;
				return r;
			};
		}
		return stmt;
	});
	await continueScheduledGc(f.env, undefined, true);
	expect(f.job().orphanPrepared).toBe(true);
	expect(f.count('chunk')).toBe(1001);
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(f.job().chunkAfter).toBe(1000);
	expect(f.count('chunk')).toBe(1);
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(f.count('chunk')).toBe(0);
	expect(preparations).toBe(1);
	expect(f.env.CACHE_BUCKET.delete).toHaveBeenCalledTimes(2);
});

it('makes progress after a slow graph query and refreshes new references before remaining deletions', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
	const f = fixture(120);
	const prepare = f.db.prepare.bind(f.db);
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.startsWith('WITH RECURSIVE candidate(id)') && sql.includes('o.id > ?3')) {
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				const r = await all<T>();
				vi.advanceTimersByTime(21_000);
				return r;
			};
		}
		return stmt;
	});
	await continueScheduledGc(f.env, undefined, true);
	expect(f.count('object')).toBe(21);
	expect(f.count('path_purge')).toBe(1);
	f.sqlite
		.prepare(
			'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,refs,created_at) VALUES(121,1,1,?,?,?,?)'
		)
		.run(
			String(121).padStart(32, '0'),
			'/nix/store/' + String(121).padStart(32, '0') + '-parent',
			JSON.stringify([String(120).padStart(32, '0') + '-fixture']),
			new Date().toISOString()
		);
	let slices = 0;
	while (f.job() && slices++ < 5) {
		vi.advanceTimersByTime(60_000);
		await continueScheduledGc(f.env);
	}
	expect(f.job()).toBeNull();
	expect(f.sqlite.prepare('SELECT id FROM object ORDER BY id').all()).toEqual([
		{ id: 120 },
		{ id: 121 }
	]);
});

it.each(['cache', 'global'])(
	'makes size eviction progress when its %s preflight consumes the budget',
	async (scope) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
		const f = fixture(2);
		f.sqlite.exec('UPDATE cache SET retention_period=NULL');
		if (scope === 'cache') f.sqlite.exec('UPDATE cache SET retention_max_bytes=5');
		else f.sqlite.exec("INSERT INTO server_config(key,value) VALUES('global_max_bytes','5')");
		f.sqlite
			.prepare(
				"INSERT INTO chunk(id,state,chunk_hash,chunk_size,file_size,remote_file,remote_file_id,created_at) VALUES(1,'V','budget',10,10,'{\"key\":\"budget\"}','budget',?)"
			)
			.run(new Date(Date.now() - 86400_000).toISOString());
		f.sqlite.exec("INSERT INTO chunkref(nar_id,seq,chunk_id,chunk_hash) VALUES(1,0,1,'budget')");
		const prepare = f.db.prepare.bind(f.db);
		vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
			const stmt = prepare(sql);
			const expensive =
				scope === 'cache'
					? sql.includes('FROM (SELECT DISTINCT nar_id FROM object WHERE cache_id = ?1)')
					: sql === "SELECT COALESCE(SUM(file_size), 0) AS n FROM chunk WHERE state = 'V'";
			if (expensive) {
				const all = stmt.all.bind(stmt);
				stmt.all = async <T>() => {
					const r = await all<T>();
					r.meta.duration = 1_100;
					return r;
				};
			}
			return stmt;
		});
		await continueScheduledGc(f.env, undefined, true);
		expect(f.count('object')).toBe(1);
		let slices = 0;
		while (f.job() && slices++ < 10) {
			vi.advanceTimersByTime(60_000);
			await continueScheduledGc(f.env);
		}
		expect(f.job()).toBeNull();
		expect(f.count('object')).toBe(0);
	}
);

it('checkpoints integrity probes and bounded report pages without repeating completed scans', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-08T12:00:00Z'));
	const f = fixture(600);
	f.sqlite.exec('UPDATE cache SET retention_period=NULL');
	// Real Nix reference hashes are 32 characters; use the same missing edge for every parent.
	f.sqlite
		.prepare('UPDATE object SET refs=?')
		.run(JSON.stringify(['z'.repeat(32) + '-dependency']));
	const prepare = f.db.prepare.bind(f.db);
	let probes = 0;
	const pages: number[] = [];
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes('SELECT r.ref_hash AS h') || sql.includes('AS incomplete')) {
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				const result = await all<T>();
				if (sql.includes('AS incomplete')) pages.push(result.results.length);
				else probes++;
				if (result.results.length) result.meta.duration = 1_100;
				return result;
			};
		}
		return stmt;
	});
	const analyze = vi.spyOn(f.db, 'exec');
	await continueScheduledGc(f.env, undefined, true);
	expect(f.job()).toMatchObject({ phase: 7, integrityWork: { probed: true, after: 256 } });
	expect(pages).toEqual([256]);
	for (let i = 0; f.job() && i < 10; i++) {
		vi.advanceTimersByTime(60_000);
		await continueScheduledGc(f.env);
	}
	expect(f.job()).toBeNull();
	expect(probes).toBe(0);
	expect(pages).toEqual([256, 256, 88, 0]);
	const summary = JSON.parse(
		String(f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_last_run'").get()!.value)
	);
	expect(summary.integrity.incompleteObjects).toBe(600);
	expect(summary.integrity.examples).toHaveLength(20);
	expect(summary.integrity.examples[0]).toContain('00000000000000000000000000000001');
	expect(analyze).toHaveBeenCalledWith('PRAGMA optimize');
});

it('skips abandoned-cache deletion scans when no cache is eligible', async () => {
	const f = fixture();
	const prepare = f.db.prepare.bind(f.db);
	const queries: string[] = [];
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		queries.push(sql);
		return prepare(sql);
	});
	await runGc(f.env, { integrityReport: false });
	expect(queries.some((q) => q.startsWith('DELETE FROM object WHERE cache_id IN'))).toBe(false);
});

it('resumes bounded broken-closure discovery past covered windows on the same cache', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-08T12:00:00Z'));
	const f = fixture(1026);
	f.sqlite.exec('UPDATE cache SET retention_period=NULL,purge_broken_after_days=7');
	const missing = 'z'.repeat(32) + '-missing';
	const refs = Array.from({ length: 1025 }, (_, i) => String(i + 2).padStart(32, '0') + '-fixture');
	f.sqlite.prepare('UPDATE object SET refs=? WHERE id=1').run(JSON.stringify([...refs, missing]));
	const prepare = f.db.prepare.bind(f.db);
	const windows: number[] = [];
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes('SELECT ref_hash FROM object_ref WHERE ref_hash > ?1')) {
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				const result = await all<T>();
				windows.push(result.results.length);
				result.meta.duration = 1_100;
				return result;
			};
		}
		return stmt;
	});
	await continueScheduledGc(f.env, undefined, true);
	expect(f.job()).toMatchObject({ phase: 6, brokenCacheId: 1 });
	const after = f.sqlite
		.prepare('SELECT after_hash FROM broken_purge_state WHERE cache_id=1')
		.get()!.after_hash;
	expect(after).toBe(String(513).padStart(32, '0'));
	// A second enabled cache must not steal the continuation after last_run_at changed.
	f.sqlite
		.prepare(
			"INSERT INTO cache(id,name,keypair,purge_broken_after_days,created_at) VALUES(2,'second','k',7,?)"
		)
		.run(new Date().toISOString());
	for (let i = 0; f.job() && i < 10; i++) {
		vi.advanceTimersByTime(60_000);
		await continueScheduledGc(f.env);
	}
	expect(f.job()).toBeNull();
	expect(windows).toEqual([513, 513, 2]);
	expect(f.sqlite.prepare('SELECT COUNT(*) AS n FROM broken_purge_state').get()!.n).toBe(1);
	expect(f.sqlite.prepare('SELECT ref_hash FROM broken_reference').get()!.ref_hash).toBe(
		'z'.repeat(32)
	);
	const summary = JSON.parse(
		String(f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_last_run'").get()!.value)
	);
	expect(summary.stats).toMatchObject({
		automatic_refs_checked: 1,
		automatic_purge_errors: 0,
		automatic_objects_removed: 0
	});
});

it('rotates bounded integrity probes across nights without starving later hashes', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
	const f = fixture();
	f.sqlite.exec('UPDATE cache SET retention_period=NULL');
	const hashes = Array.from({ length: 600 }, (_, i) => String(i + 10).padStart(32, '0'));
	f.sqlite.prepare('UPDATE object SET refs=?').run(JSON.stringify(hashes.map((h) => h + '-dep')));
	f.sqlite
		.prepare(
			"INSERT INTO upstream(id,url,public_key,ttl,created_at) VALUES(1,'https://up.test','k',86400,?)"
		)
		.run(new Date().toISOString());
	for (const h of hashes)
		f.sqlite.prepare('INSERT INTO upstream_check VALUES(1,?,0,?)').run(h, new Date().toISOString());
	const prepare = f.db.prepare.bind(f.db);
	let queries = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes('SELECT r.ref_hash AS h')) {
			expect(sql).toContain('json_each(?1)');
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				queries++;
				const r = await all<T>();
				r.meta.duration = 1100;
				return r;
			};
		}
		return stmt;
	});
	const totals: number[] = [];
	for (let night = 0; night < 3; night++) {
		await continueScheduledGc(f.env, undefined, true);
		for (let i = 0; f.job() && i < 20; i++) {
			vi.advanceTimersByTime(60_000);
			await continueScheduledGc(f.env);
		}
		expect(f.job()).toBeNull();
		const summary = JSON.parse(
			String(
				f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_last_run'").get()!.value
			)
		);
		totals.push(summary.stats.integrity_refs_probed);
	}
	expect(totals).toEqual([250, 250, 100]);
	expect(queries).toBe(3);
	expect(
		f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_integrity_probe_after'").get()!
			.value
	).toBe('');
});

it('defers a repeatedly resource-limited integrity phase and still reaches ANALYZE', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
	const f = fixture();
	f.sqlite.exec('UPDATE cache SET retention_period=NULL');
	f.sqlite.prepare("INSERT INTO server_config VALUES('gc_last_run',?)").run(
		JSON.stringify({
			at: '2026-11-16',
			stats: {},
			integrity: { incompleteObjects: 9, examples: ['previous-warning'] }
		})
	);
	const prepare = f.db.prepare.bind(f.db);
	let failures = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes('AS incomplete'))
			stmt.all = vi.fn(async () => {
				failures++;
				throw new Error(
					'D1 DB is overloaded. Too many resources consumed within a 10 second window'
				);
			});
		return stmt;
	});
	const analyze = vi.spyOn(f.db, 'exec');
	for (let i = 0; i < 3; i++) {
		const running = continueScheduledGc(f.env, undefined, i === 0);
		await vi.advanceTimersByTimeAsync(15_000);
		await running;
		if (i < 2) expect(f.job().phase).toBe(7);
		vi.advanceTimersByTime(60_000);
	}
	expect(f.job().phase).toBe(8);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(failures).toBe(3);
	expect(analyze).toHaveBeenCalledWith('PRAGMA optimize');
	const summary = JSON.parse(
		String(f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_last_run'").get()!.value)
	);
	expect(summary.stats.advisory_phases_deferred).toBe(1);
	expect(summary.integrity).toMatchObject({
		incompleteObjects: 9,
		deferred: true,
		examples: ['previous-warning']
	});
});

it('keeps committed purge progress and stops retrying a later resource-limited plan', async () => {
	// SQLite's one-hour confirmation guard uses its real clock. Start the
	// fake JS clock at the same time, rather than a date that will expire.
	vi.useFakeTimers();
	const f = fixture(4);
	f.sqlite.exec('UPDATE cache SET retention_period=NULL,purge_broken_after_days=7');
	for (let id = 1; id <= 4; id++)
		f.sqlite
			.prepare('UPDATE object SET refs=? WHERE id=?')
			.run(JSON.stringify([String(100 + id).padStart(32, '0') + '-missing']), id);
	await continueScheduledGc(f.env, undefined, true);
	expect(f.job()).toBeNull();
	f.sqlite
		.prepare('UPDATE broken_reference SET first_missing_at=?')
		.run(new Date(Date.now() - 8 * 86400_000).toISOString());
	const prepare = f.db.prepare.bind(f.db);
	let plans = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes('AS blocked')) {
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				plans++;
				if (plans > 1)
					throw new Error(
						'D1 DB is overloaded. Too many resources consumed within a 10 second window'
					);
				const result = await all<T>();
				result.meta.duration = 1100;
				return result;
			};
		}
		return stmt;
	});
	const analyze = vi.spyOn(f.db, 'exec');
	for (let i = 0; i < 4; i++) {
		const running = continueScheduledGc(f.env, undefined, i === 0);
		await vi.advanceTimersByTimeAsync(15_000);
		await running;
		if (i === 0) {
			expect(f.job().brokenWork.pending).toMatchObject({
				plans: 1,
				stats: { automatic_objects_removed: 1 }
			});
			expect(f.count('object')).toBe(3);
		}
		if (i > 0)
			expect(
				f.sqlite.prepare('SELECT purge_after_hash FROM broken_purge_state WHERE cache_id=1').get()!
					.purge_after_hash
			).toBe(String(101 + i).padStart(32, '0'));
		vi.advanceTimersByTime(60_000);
	}
	expect(f.job().phase).toBe(7);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(plans).toBe(4);
	expect(f.count('object')).toBe(3);
	const summary = JSON.parse(
		String(f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_last_run'").get()!.value)
	);
	expect(summary.stats).toMatchObject({
		automatic_objects_removed: 1,
		advisory_phases_deferred: 1,
		automatic_purge_deferred: 3
	});
	expect(analyze).toHaveBeenCalledWith('PRAGMA optimize');
});

it('queues one resumable instance-wide operation and persists its completion', async () => {
	const f = fixture();
	const queued = await queueGc(f.env);
	expect(queued).toMatchObject({ state: 'pending', dryRun: false });
	expect(f.count('object')).toBe(1);
	expect((await queueGc(f.env, true)).id).toBe(queued.id);
	await continueScheduledGc(f.env);
	expect(await readGcOperation(f.db)).toMatchObject({
		id: queued.id,
		state: 'complete',
		dryRun: false
	});
	expect(f.count('object')).toBe(0);
});
it('a queued preview survives refresh and completes without deleting paths or replacing GC history', async () => {
	const f = fixture();
	const queued = await queueGc(f.env, true);
	expect(await readGcOperation(f.db)).toEqual(queued);
	await continueScheduledGc(f.env);
	expect(await readGcOperation(f.db)).toMatchObject({
		state: 'complete',
		dryRun: true,
		stats: { expired_objects_reaped: 1 }
	});
	expect(f.count('object')).toBe(1);
	expect(
		f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_last_run'").get()
	).toBeUndefined();
});

it.each([false, true])(
	'bounds bootstrap throttling without modifying durable state (queued=%s)',
	async (queued) => {
		vi.useFakeTimers();
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const f = fixture();
		if (queued) await queueGc(f.env, true);
		const prior = f.job(),
			before = f.totalChanges(),
			prepare = f.db.prepare.bind(f.db);
		const reads = vi
			.fn()
			.mockRejectedValue(
				new Error(
					'D1_ERROR: Your account is generating too much load on D1 DBs. Please back off and try again later.'
				)
			);
		const spy = vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
			const stmt = prepare(sql);
			if (sql.includes("WHERE key='gc_job'")) stmt.all = reads;
			return stmt;
		});
		const pending = continueScheduledGc(f.env);
		await vi.advanceTimersByTimeAsync(9999);
		expect(reads).toHaveBeenCalledTimes(1);
		expect(f.totalChanges()).toBe(before);
		await vi.advanceTimersByTimeAsync(1);
		await expect(pending).resolves.toBeUndefined();
		expect(reads).toHaveBeenCalledTimes(2);
		expect(f.totalChanges()).toBe(before);
		expect(f.job()).toEqual(prior);
		expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
			expect.objectContaining({
				event: 'nimbus.gc.deferred',
				stage: 'bootstrap',
				reason: 'resources'
			})
		);
		spy.mockRestore();
		await vi.advanceTimersByTimeAsync(60000);
		await continueScheduledGc(f.env);
		expect(f.job()).toBeNull();
		expect(f.count('object')).toBe(1);
	}
);
it('retries a throttled nightly checkpoint after the resource window and still starts maintenance', async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const f = fixture();
	const prepare = f.db.prepare.bind(f.db);
	let reads = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes("WHERE key='gc_job'") && ++reads === 1)
			stmt.all = vi
				.fn()
				.mockRejectedValue(
					new Error(
						'D1_ERROR: Your account is generating too much load on D1 DBs. Please back off and try again later.'
					)
				);
		return stmt;
	});
	const pending = continueScheduledGc(f.env, undefined, true);
	await vi.advanceTimersByTimeAsync(10000);
	await pending;
	expect(f.job()).toBeNull();
	expect(f.count('object')).toBe(0);
	expect(await readGcOperation(f.db)).toMatchObject({ state: 'complete' });
});
it('preserves the existing checkpoint and releases its lock if reloading after acquisition is throttled', async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, 'random').mockReturnValue(0);
	const f = fixture();
	await queueGc(f.env, true);
	const prior = f.job(),
		prepare = f.db.prepare.bind(f.db);
	let reads = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes("WHERE key='gc_job'") && ++reads === 2)
			stmt.all = vi
				.fn()
				.mockRejectedValue(
					new Error(
						'D1_ERROR: Your account is generating too much load on D1 DBs. Please back off and try again later.'
					)
				);
		return stmt;
	});
	const pending = continueScheduledGc(f.env);
	await vi.advanceTimersByTimeAsync(15000);
	await pending;
	expect(f.job()).toEqual(prior);
	expect(
		f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_lock'").get()
	).toBeUndefined();
});

it('skips the retention closure CTE when only live-referenced detached objects exist', async () => {
	const f = fixture(0);
	const fresh = new Date().toISOString();
	const old = new Date(Date.now() - 30 * 86400_000).toISOString();
	const h = (n: number) => String(n).padStart(32, '0');
	// Object 1 is fresh attached and references detached object 2.
	f.sqlite
		.prepare(
			'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,refs,created_at,detached_at) VALUES(?,?,?,?,?,?,?,?)'
		)
		.run(
			1,
			1,
			1,
			h(1),
			`/nix/store/${h(1)}-fresh`,
			JSON.stringify([`${h(2)}-detached`]),
			fresh,
			null
		);
	f.sqlite
		.prepare(
			'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,refs,created_at,detached_at) VALUES(?,?,?,?,?,?,?,?)'
		)
		.run(2, 1, 1, h(2), `/nix/store/${h(2)}-detached`, '[]', old, old);
	const queries: string[] = [];
	const prepare = f.db.prepare.bind(f.db);
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		queries.push(sql);
		return prepare(sql);
	});
	const stats = await runGc(f.env, { integrityReport: false });
	expect(stats.detached_objects_reaped).toBe(0);
	expect(stats.expired_objects_reaped).toBe(0);
	expect(f.count('object')).toBe(2);
	expect(queries.filter((q) => q.startsWith('WITH RECURSIVE candidate(id)'))).toHaveLength(0);
});

it('candidate-subgraph retention handles cycles, detached chains, and gc_roots accurately', async () => {
	const f = fixture(0);
	const fresh = new Date().toISOString();
	const old = new Date(Date.now() - 30 * 86400_000).toISOString();
	const h = (n: number) => String(n).padStart(32, '0');
	const add = (id: number, refs: number[], createdAt: string, detachedAt: string | null = null) =>
		f.sqlite
			.prepare(
				'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,refs,created_at,detached_at) VALUES(?,?,?,?,?,?,?,?)'
			)
			.run(
				id,
				1,
				1,
				h(id),
				`/nix/store/${h(id)}-p`,
				JSON.stringify(refs.map((r) => `${h(r)}-p`)),
				createdAt,
				detachedAt
			);
	// 1 (fresh) -> 2 (expired) -> 3 (detached) -> 2 (cycle anchored by fresh 1): all kept
	add(1, [2], fresh);
	add(2, [3], old);
	add(3, [2], old, old);
	// 4 (expired) <-> 5 (expired) unanchored cycle: both reaped
	add(4, [5], old);
	add(5, [4], old);
	// 6 (expired, pinned via gc_root) -> 7 (detached): both kept
	add(6, [7], old);
	add(7, [], old, old);
	f.sqlite
		.prepare('INSERT INTO gc_root(cache_id,store_path_hash,created_at) VALUES(1,?,?)')
		.run(h(6), old);
	// 8 (expired) -> 9 (detached): both reaped (Phase 3 keeps 9 because 8 is attached; Phase 4 reaps both)
	add(8, [9], old);
	add(9, [], old, old);

	const stats = await runGc(f.env, { integrityReport: false });
	expect(stats.detached_objects_reaped).toBe(0);
	expect(stats.expired_objects_reaped).toBe(4);
	const remaining = f.sqlite
		.prepare('SELECT id FROM object ORDER BY id')
		.all()
		.map((r) => Number(r.id));
	expect(remaining).toEqual([1, 2, 3, 6, 7]);
});

it('cools down and releases gc_lock when checkpoint or lock release hits D1 resource overload', async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, 'random').mockReturnValue(0);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
	const f = fixture(2);
	await queueGc(f.env);
	f.sqlite.exec("UPDATE server_config SET value=json_set(value,'$.phase',4) WHERE key='gc_job'");
	const prepare = f.db.prepare.bind(f.db);
	let saveFails = 0;
	let releaseFails = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes("VALUES('gc_job'") && saveFails === 0) {
			const run = stmt.run.bind(stmt);
			stmt.run = async <T>() => {
				// Let the initial save at slice start succeed; overload the phase-end save.
				if (f.count('object') === 0 && saveFails++ === 0) {
					throw new Error(
						'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'
					);
				}
				return run<T>();
			};
		}
		if (sql.includes("DELETE FROM server_config WHERE key = 'gc_lock'") && releaseFails === 0) {
			const run = stmt.run.bind(stmt);
			stmt.run = async <T>() => {
				if (releaseFails++ === 0) {
					throw new Error(
						'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'
					);
				}
				return run<T>();
			};
		}
		return stmt;
	});
	const running = continueScheduledGc(f.env);
	await vi.advanceTimersByTimeAsync(25_000);
	await running;
	expect(saveFails).toBe(1);
	expect(
		f.sqlite.prepare("SELECT value FROM server_config WHERE key='gc_lock'").get()
	).toBeUndefined();
});

it('advances cacheAfter on dry-run detached pass so resumed slices do not double-count', async () => {
	vi.useFakeTimers();
	vi.spyOn(console, 'log').mockImplementation(() => {});
	const f = fixture(0);
	const old = new Date(Date.now() - 30 * 86400_000).toISOString();
	const h = (n: number) => String(n).padStart(32, '0');
	f.sqlite
		.prepare("INSERT INTO cache(id,name,keypair,created_at) VALUES(2,'second','k',?)")
		.run(old);
	f.sqlite
		.prepare(
			'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,created_at,detached_at) VALUES(1,1,1,?,?,?,?),(2,2,1,?,?,?,?)'
		)
		.run(h(1), `/nix/store/${h(1)}-a`, old, old, h(2), `/nix/store/${h(2)}-b`, old, old);
	await queueGc(f.env, true);
	f.sqlite.exec("UPDATE server_config SET value=json_set(value,'$.phase',3) WHERE key='gc_job'");
	const prepare = f.db.prepare.bind(f.db);
	let calls = 0;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes('o.detached_at IS NOT NULL') && sql.includes('NOT IN (SELECT id FROM keep)')) {
			const all = stmt.all.bind(stmt);
			stmt.all = async <T>() => {
				const r = await all<T>();
				if (++calls === 1) r.meta.duration = 1_100;
				return r;
			};
		}
		return stmt;
	});
	await continueScheduledGc(f.env);
	expect(f.job()).toMatchObject({ phase: 3, cacheAfter: 1, stats: { detached_objects_reaped: 1 } });
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(await readGcOperation(f.db)).toMatchObject({
		state: 'complete',
		dryRun: true,
		stats: { detached_objects_reaped: 2 }
	});
});

it('defers a repeatedly resource-limited PRAGMA optimize phase and completes the job', async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, 'random').mockReturnValue(0);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
	const f = fixture(0);
	await queueGc(f.env);
	f.sqlite.exec("UPDATE server_config SET value=json_set(value,'$.phase',15) WHERE key='gc_job'");
	const exec = vi
		.spyOn(f.db, 'exec')
		.mockRejectedValue(
			new Error(
				'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'
			)
		);
	for (let i = 0; i < 3; i++) {
		const running = continueScheduledGc(f.env);
		await vi.advanceTimersByTimeAsync(15_000);
		await running;
		vi.advanceTimersByTime(60_000);
	}
	expect(f.job()).toMatchObject({ phase: 16, stats: { advisory_phases_deferred: 1 } });
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(exec).toHaveBeenCalledTimes(3);
	expect(exec).toHaveBeenCalledWith('PRAGMA optimize');
	expect(await readGcOperation(f.db)).toMatchObject({ state: 'complete' });
});

it('invalidates resumed retention work when cache retention_period increases between slices', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));
	const f = fixture(0);
	const daysAgo = (d: number) => new Date(Date.now() - d * 86400_000).toISOString();
	const h = (n: number) => String(n).padStart(32, '0');
	f.sqlite.exec('UPDATE cache SET retention_period = 7 WHERE id = 1');
	// 120 objects, all 10 days old (expired under 7d, fresh under 30d).
	const insert = f.sqlite.prepare(
		'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,created_at) VALUES(?,1,1,?,?,?)'
	);
	for (let i = 1; i <= 120; i++) insert.run(i, h(i), `/nix/store/${h(i)}-p`, daysAgo(10));
	await queueGc(f.env);
	f.sqlite.exec("UPDATE server_config SET value=json_set(value,'$.phase',4) WHERE key='gc_job'");
	const batch = f.db.batch.bind(f.db);
	const spy = vi.spyOn(f.db, 'batch').mockImplementation(async (stmts) => {
		const rows = await batch(stmts);
		if (f.count('object') === 21) for (const r of rows) r.meta.rows_written = 1_500;
		return rows;
	});
	await continueScheduledGc(f.env);
	expect(f.job()).toMatchObject({
		phase: 4,
		retentionWork: { cacheId: 1, retentionPeriod: 7, afterId: 99 }
	});
	expect(f.count('object')).toBe(21);
	spy.mockRestore();
	// Admin raises retention to 30 days before the next slice resumes.
	f.sqlite.exec('UPDATE cache SET retention_period = 30 WHERE id = 1');
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	// Remaining 21 objects (10 days old) must survive under the new 30-day policy.
	expect(f.count('object')).toBe(21);
});

it('reaps a detached tail after yielding at exactly 99 expired attached objects', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));
	const f = fixture(0);
	const old = new Date(Date.now() - 30 * 86400_000).toISOString();
	const h = (n: number) => String(n).padStart(32, '0');
	const insert = f.sqlite.prepare(
		'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,refs,created_at,detached_at) VALUES(?,1,1,?,?,?,?,?)'
	);
	// 99 expired attached objects where object 1 references detached object 100.
	insert.run(1, h(1), `/nix/store/${h(1)}-p`, JSON.stringify([`${h(100)}-detached`]), old, null);
	for (let i = 2; i <= 99; i++) insert.run(i, h(i), `/nix/store/${h(i)}-p`, '[]', old, null);
	insert.run(100, h(100), `/nix/store/${h(100)}-detached`, '[]', old, old);
	const batch = f.db.batch.bind(f.db);
	const spy = vi.spyOn(f.db, 'batch').mockImplementation(async (stmts) => {
		const rows = await batch(stmts);
		// Force a write-budget yield right after the 99-object deletion batch.
		if (f.count('object') === 1) for (const r of rows) r.meta.rows_written = 1_500;
		return rows;
	});
	await continueScheduledGc(f.env, undefined, true);
	expect(f.job()).toMatchObject({ phase: 4, retentionWork: { cacheId: 1, afterId: 99 } });
	expect(f.count('object')).toBe(1);
	spy.mockRestore();
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(f.count('object')).toBe(0);
});

it('does not skip the next broken-closure group when a post-purge checkpoint hits resource overload', async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, 'random').mockReturnValue(0);
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
	const f = fixture(2);
	f.sqlite.exec('UPDATE cache SET retention_period=NULL,purge_broken_after_days=7');
	for (let id = 1; id <= 2; id++)
		f.sqlite
			.prepare('UPDATE object SET refs=? WHERE id=?')
			.run(JSON.stringify([String(100 + id).padStart(32, '0') + '-missing']), id);
	await continueScheduledGc(f.env, undefined, true);
	expect(f.job()).toBeNull();
	f.sqlite
		.prepare('UPDATE broken_reference SET first_missing_at=?')
		.run(new Date(Date.now() - 8 * 86400_000).toISOString());
	const prepare = f.db.prepare.bind(f.db);
	let checkpointOverloaded = false;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		const stmt = prepare(sql);
		if (sql.includes("VALUES('gc_job'") && !checkpointOverloaded) {
			const run = stmt.run.bind(stmt);
			stmt.run = async <T>() => {
				// Overload the forced checkpoint right after group 1 has been purged.
				if (!checkpointOverloaded && f.count('object') === 1) {
					checkpointOverloaded = true;
					throw new Error(
						'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'
					);
				}
				return run<T>();
			};
		}
		return stmt;
	});
	const running = continueScheduledGc(f.env, undefined, true);
	await vi.advanceTimersByTimeAsync(15_000);
	await running;
	expect(checkpointOverloaded).toBe(true);
	// Group 2 must still be queued, not skipped by the fairness cursor.
	expect(f.job().brokenWork.pending.queue).toEqual([[String(102).padStart(32, '0')]]);
	vi.advanceTimersByTime(60_000);
	await continueScheduledGc(f.env);
	expect(f.job()).toBeNull();
	expect(f.count('object')).toBe(0);
});

it('keeps a republished path and its dependencies despite a stale last pull, using indexed scans', async () => {
	const f = fixture(3);
	f.sqlite
		.prepare('UPDATE object SET last_accessed_at=created_at, created_at=?,refs=? WHERE id=1')
		.run(new Date().toISOString(), JSON.stringify([String(2).padStart(32, '0') + '-dep']));
	const plans: string[][] = [];
	const prepare = f.db.prepare.bind(f.db);
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		if (sql.includes('INDEXED BY idx_object_cache_created'))
			plans.push(
				f.sqlite
					.prepare('EXPLAIN QUERY PLAN ' + sql)
					.all()
					.map((r) => String(r.detail))
			);
		return prepare(sql);
	});
	const stats = await runGc(f.env, { integrityReport: false });
	expect(stats.expired_objects_reaped).toBe(1);
	expect(f.sqlite.prepare('SELECT id FROM object ORDER BY id').all()).toEqual([
		{ id: 1 },
		{ id: 2 }
	]);
	expect(plans).toHaveLength(2);
	for (const plan of plans)
		expect(plan).toContainEqual(
			expect.stringContaining('idx_object_cache_created (cache_id=? AND created_at<?)')
		);
});

it.each(['touch', 'revive', 'pin', 'parent', 'unsynced', 'reattach'])(
	'rechecks a concurrent %s inside the deletion batch',
	async (kind) => {
		const f = fixture();
		// Isolate the detached pass. A bare reattach leaves the original publication expired.
		if (kind === 'reattach')
			f.sqlite.exec(
				'UPDATE cache SET retention_period=NULL; UPDATE object SET detached_at=created_at'
			);
		const prepare = f.db.prepare.bind(f.db);
		let injected = false;
		vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
			if (!injected && sql.startsWith('INSERT OR IGNORE INTO path_purge')) {
				injected = true;
				const now = new Date().toISOString();
				if (kind === 'touch') f.sqlite.prepare('UPDATE object SET last_accessed_at=?').run(now);
				if (kind === 'revive') f.sqlite.prepare('UPDATE object SET created_at=?').run(now);
				if (kind === 'reattach') f.sqlite.exec('UPDATE object SET detached_at=NULL');
				if (kind === 'pin')
					f.sqlite.exec(
						'INSERT INTO gc_root(cache_id,store_path_hash,created_at) SELECT cache_id,store_path_hash,created_at FROM object'
					);
				if (kind === 'parent' || kind === 'unsynced') {
					f.sqlite
						.prepare(
							"INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,created_at,refs) SELECT 2,1,1,'parent','parent',?,json_array(store_path_hash||'-dep') FROM object WHERE id=1"
						)
						.run(now);
					if (kind === 'parent')
						f.sqlite.exec(
							"INSERT INTO object_ref SELECT 2,store_path_hash,1 FROM object WHERE id=1;UPDATE server_config SET value='2' WHERE key='ref_sync_watermark'"
						);
				}
			}
			return prepare(sql);
		});
		const stats = await runGc(f.env, { integrityReport: false });
		expect(injected).toBe(true);
		expect(f.sqlite.prepare('SELECT id FROM object WHERE id=1').get()).toBeDefined();
		expect(stats.expired_objects_reaped + stats.detached_objects_reaped).toBe(0);
		expect(f.count('path_purge')).toBe(0);
	}
);

it('journals only the surviving deletion subset and advances past a guarded row', async () => {
	const f = fixture(3);
	const prepare = f.db.prepare.bind(f.db);
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		if (sql.startsWith('INSERT OR IGNORE INTO path_purge'))
			f.sqlite
				.prepare('UPDATE object SET last_accessed_at=? WHERE id=2')
				.run(new Date().toISOString());
		return prepare(sql);
	});
	const stats = await runGc(f.env, { integrityReport: false });
	expect(stats.expired_objects_reaped).toBe(2);
	expect(f.sqlite.prepare('SELECT id FROM object').all()).toEqual([{ id: 2 }]);
	expect(
		f.sqlite.prepare('SELECT removed,json_array_length(objects) n FROM path_purge').get()
	).toEqual({ removed: 2, n: 2 });
});

it('splits a high-fanout retention page without losing the tail', async () => {
	const f = fixture(65);
	f.sqlite
		.prepare('UPDATE object SET refs=?')
		.run(
			JSON.stringify(
				Array.from({ length: 5 }, (_, i) => String(100 + i).padStart(32, '0') + '-missing')
			)
		);
	const stats = await runGc(f.env, { integrityReport: false });
	expect(stats.expired_objects_reaped).toBe(65);
	expect(f.sqlite.prepare('SELECT removed FROM path_purge ORDER BY rowid').all()).toEqual([
		{ removed: 38 },
		{ removed: 27 }
	]);
});

it.each(['pin', 'touch', 'unsynced'] as const)(
	'protects a dependency across page boundaries when an out-of-page ancestor gets %s',
	async (kind) => {
		const f = fixture(100);
		const h = (n: number) => String(n).padStart(32, '0');
		// Expired parent 100 (outside the 99-row first page) references expired child 1 (inside page 1).
		f.sqlite.prepare('UPDATE object SET refs=? WHERE id=100').run(JSON.stringify([`${h(1)}-dep`]));
		const prepare = f.db.prepare.bind(f.db);
		let injected = false;
		vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
			if (!injected && sql.startsWith('INSERT OR IGNORE INTO path_purge')) {
				injected = true;
				const now = new Date().toISOString();
				if (kind === 'pin') {
					f.sqlite
						.prepare('INSERT INTO gc_root(cache_id,store_path_hash,created_at) VALUES(1,?,?)')
						.run(h(100), now);
				} else if (kind === 'touch') {
					f.sqlite.prepare('UPDATE object SET last_accessed_at=? WHERE id=100').run(now);
				} else {
					f.sqlite
						.prepare(
							'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,created_at,refs) VALUES(101,1,1,?,?,?,?)'
						)
						.run(h(101), `/nix/store/${h(101)}-new`, now, JSON.stringify([`${h(100)}-parent`]));
				}
			}
			return prepare(sql);
		});
		await runGc(f.env, { integrityReport: false });
		expect(injected).toBe(true);
		const surviving = f.sqlite
			.prepare('SELECT id FROM object ORDER BY id')
			.all()
			.map((r) => Number(r.id));
		expect(surviving).toContain(1);
		expect(surviving).toContain(100);
	}
);

it('protects descendants in a >99-object size closure when the victim is touched before deletion', async () => {
	const f = fixture(0);
	const h = (n: number) => String(n).padStart(32, '0');
	const now = new Date().toISOString();
	f.sqlite.exec('UPDATE cache SET retention_period=NULL, retention_max_bytes=50 WHERE id=1');
	f.sqlite.exec(
		"INSERT INTO chunk(id,state,chunk_hash,chunk_size,file_size,remote_file,remote_file_id,created_at) VALUES(1,'V','ch1',100,100,'{}','k1','2026-01-01')"
	);
	f.sqlite.exec('UPDATE nar SET file_size=100 WHERE id=1');
	f.sqlite.exec("INSERT INTO chunkref(nar_id,seq,chunk_id,chunk_hash) VALUES(1,0,1,'ch1')");
	// Chain of 105 objects: 1 -> 2 -> ... -> 105 (spans two 99-row deletion pages).
	const insert = f.sqlite.prepare(
		'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,refs,created_at) VALUES(?,1,1,?,?,?,?)'
	);
	for (let i = 1; i <= 105; i++) {
		insert.run(
			i,
			h(i),
			`/nix/store/${h(i)}-p`,
			i < 105 ? JSON.stringify([`${h(i + 1)}-p`]) : '[]',
			now
		);
	}
	const prepare = f.db.prepare.bind(f.db);
	let touched = false;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		if (!touched && sql.startsWith('INSERT OR IGNORE INTO path_purge')) {
			touched = true;
			// Victim 1 is touched right before page 1's atomic receipt+delete runs.
			f.sqlite
				.prepare('UPDATE object SET last_accessed_at=? WHERE id=1')
				.run(new Date(Date.now() + 1000).toISOString());
		}
		return prepare(sql);
	});
	const stats = await runGc(f.env, { integrityReport: false });
	expect(touched).toBe(true);
	expect(stats.size_evicted_objects).toBe(0);
	expect(f.count('object')).toBe(105);
	expect(f.count('path_purge')).toBe(0);
});

it('remeasures size budget after a partial closure eviction instead of over-evicting', async () => {
	const f = fixture(0);
	const h = (n: number) => String(n).padStart(32, '0');
	const t1 = '2026-10-01T00:00:00.000Z';
	const t2 = '2026-10-02T00:00:00.000Z';
	// Cache limit 150 bytes: victim 1 (100B, old) -> dep 2 (100B); unrelated 3 (100B, newer).
	// Total = 300B > 150B. If dep 2 is pinned concurrently, victim 1 is still deleted (100B freed -> 200B),
	// wait: if limit is 250B, deleting victim 1 alone brings total to 200B <= 250B, so unrelated 3 MUST NOT be evicted!
	f.sqlite.exec('UPDATE cache SET retention_period=NULL, retention_max_bytes=250 WHERE id=1');
	for (const id of [1, 2, 3]) {
		f.sqlite
			.prepare(
				"INSERT OR REPLACE INTO nar(id,state,nar_hash,nar_size,file_size,created_at) VALUES(?,'V',?,100,100,?)"
			)
			.run(id, `nar${id}`, t1);
	}
	f.sqlite
		.prepare(
			'INSERT INTO object(id,cache_id,nar_id,store_path_hash,store_path,refs,created_at) VALUES(1,1,1,?,?,?,?),(2,1,2,?,?,?,?),(3,1,3,?,?,?,?)'
		)
		.run(
			h(1),
			`/nix/store/${h(1)}-a`,
			JSON.stringify([`${h(2)}-b`]),
			t1,
			h(2),
			`/nix/store/${h(2)}-b`,
			'[]',
			t1,
			h(3),
			`/nix/store/${h(3)}-c`,
			'[]',
			t2
		);
	const prepare = f.db.prepare.bind(f.db);
	let pinned = false;
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		if (!pinned && sql.startsWith('INSERT OR IGNORE INTO path_purge')) {
			pinned = true;
			f.sqlite
				.prepare('INSERT INTO gc_root(cache_id,store_path_hash,created_at) VALUES(1,?,?)')
				.run(h(2), t2);
		}
		return prepare(sql);
	});
	const stats = await runGc(f.env, { integrityReport: false });
	expect(pinned).toBe(true);
	expect(stats.size_evicted_objects).toBe(1);
	const remaining = f.sqlite
		.prepare('SELECT id FROM object ORDER BY id')
		.all()
		.map((r) => Number(r.id));
	// Object 2 (pinned) and object 3 (cache is now 200B <= 250B) both survive.
	expect(remaining).toEqual([2, 3]);
});

it('recovers deletion accounting when dbBatch retries after an ambiguous commit', async () => {
	const f = fixture(2);
	const original = f.db.batch.bind(f.db);
	let lost = false;
	vi.spyOn(f.db, 'batch').mockImplementation(async (stmts) => {
		const rows = await original(stmts);
		if (!lost && f.count('object') === 0 && f.count('path_purge') === 1) {
			lost = true;
			throw new Error('D1_ERROR: Network connection lost.');
		}
		return rows;
	});
	const stats = await runGc(f.env, { integrityReport: false });
	expect(lost).toBe(true);
	expect(f.count('object')).toBe(0);
	expect(stats.expired_objects_reaped).toBe(2);
});

it('uses indexed closure lookups in deleteObjects during size eviction (no full closure scans)', async () => {
	const f = fixture(3);
	const now = new Date().toISOString();
	f.sqlite.exec('UPDATE cache SET retention_period=NULL, retention_max_bytes=50 WHERE id=1');
	f.sqlite.exec("UPDATE object SET created_at='" + now + "'");
	f.sqlite.exec(
		"INSERT INTO chunk(id,state,chunk_hash,chunk_size,file_size,remote_file,remote_file_id,created_at) VALUES(1,'V','ch1',100,100,'{}','k1','2026-01-01')"
	);
	f.sqlite.exec('UPDATE nar SET file_size=100 WHERE id=1');
	f.sqlite.exec("INSERT INTO chunkref(nar_id,seq,chunk_id,chunk_hash) VALUES(1,0,1,'ch1')");
	let plan: string[] = [];
	const prepare = f.db.prepare.bind(f.db);
	vi.spyOn(f.db, 'prepare').mockImplementation((sql) => {
		if (sql.startsWith('INSERT OR IGNORE INTO path_purge')) {
			plan = f.sqlite
				.prepare('EXPLAIN QUERY PLAN ' + sql)
				.all()
				.map((r) => String(r.detail));
		}
		return prepare(sql);
	});
	await runGc(f.env, { integrityReport: false });
	expect(plan.length).toBeGreaterThan(0);
	expect(plan).toContainEqual(expect.stringContaining('SEARCH cl USING AUTOMATIC COVERING INDEX'));
	expect(plan.some((d) => /^SCAN cl\b|^SCAN cl2\b/.test(d))).toBe(false);
});

it('yields after a write-budget-truncated retention batch instead of running stub pages', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-12-21T03:00:00Z'));
	const f = fixture(65);
	f.sqlite
		.prepare('UPDATE object SET refs=?')
		.run(
			JSON.stringify(
				Array.from({ length: 5 }, (_, i) => String(100 + i).padStart(32, '0') + '-missing')
			)
		);
	// Pre-sync refs and start at Phase 4 (retention) so the write window is clean.
	await runGc(f.env, { integrityReport: false, dryRun: true });
	f.sqlite.exec(
		`INSERT OR REPLACE INTO server_config(key,value) VALUES('gc_job', '${JSON.stringify({
			phase: 4,
			cacheAfter: 0,
			stats: {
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
			},
			integrity: null,
			nextAt: 0,
			startedAt: '2026-12-21T03:00:00Z'
		})}')`
	);
	// Simulate D1 reporting 900 rows_written (< 1000 budget) on each deletion batch:
	// without gcYieldWrites, checkpoint() would not yield and the loop would run
	// 1-object stub batches to cross 1000.
	const origBatch = f.db.batch.bind(f.db);
	vi.spyOn(f.db, 'batch').mockImplementation(async (stmts) => {
		const res = await origBatch(stmts);
		if (stmts.length === 5 && res[3]?.results?.length) {
			res[3].meta = { ...res[3].meta, rows_written: 900 };
		}
		return res;
	});
	await continueScheduledGc(f.env);
	// Exactly one 38-row batch committed before yielding; no 1-object stub pages.
	expect(f.sqlite.prepare('SELECT removed FROM path_purge ORDER BY rowid').all()).toEqual([
		{ removed: 38 }
	]);
	const job = f.job();
	expect(job.phase).toBe(4);
	expect(job.retentionWork?.afterId).toBe(38);
	expect(job.nextAt).toBeGreaterThan(Date.now());

	// Next slice after the 10s write window finishes the remaining 27 rows in one batch.
	vi.advanceTimersByTime(11_000);
	await continueScheduledGc(f.env);
	expect(f.sqlite.prepare('SELECT removed FROM path_purge ORDER BY rowid').all()).toEqual([
		{ removed: 38 },
		{ removed: 27 }
	]);
	expect(f.count('object')).toBe(0);
});

it('runs phase 7 closure integrity reads on a read replica session', async () => {
	const f = fixture(2);
	f.sqlite.exec('UPDATE cache SET retention_period=NULL WHERE id=1');
	const withSession = vi.spyOn(f.db, 'withSession');
	await runGc(f.env, { integrityReport: true });
	expect(withSession).toHaveBeenCalledWith('first-unconstrained');
});
