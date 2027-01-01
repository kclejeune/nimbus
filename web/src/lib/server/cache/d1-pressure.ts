// Value-only, per-isolate backoff for speculative and overload-driven primary
// reads. Statement retries and consistency-required reads have their own bounds.
const OVERLOAD_COOLDOWN_MS = 2_000;
let overloadedUntil = 0;
let hedgePausedUntil = 0;

export function isD1Overload(error: unknown): boolean {
	return (
		isResourceWindowError(error) ||
		/\boverloaded\b|queued for too long|your account is generating too much load on D1 DBs/i.test(
			error instanceof Error ? error.message : String(error)
		)
	);
}

export const isResourceWindowError = (error: unknown) =>
	/too many resources consumed within a 10 second window/i.test(String(error));
export function noteD1Overload(error: unknown): void {
	if (!isD1Overload(error)) return;
	const now = Date.now();
	overloadedUntil = Math.max(overloadedUntil, now + OVERLOAD_COOLDOWN_MS);
	// Speculation stays off for the resource window without extending
	// ordinary metadata header waits or suppressing touches for ten seconds.
	if (isResourceWindowError(error)) hedgePausedUntil = Math.max(hedgePausedUntil, now + 10_000);
}
export function d1HedgeDelay(): number {
	return Math.max(d1OverloadDelay(), hedgePausedUntil - Date.now());
}

export function d1OverloadDelay(): number {
	return Math.max(0, overloadedUntil - Date.now());
}

// A ten-second resource rejection affects unrelated hashes too. Spread the
// retry wave across this isolate (50 reads/s), without sharing I/O promises
// or reserving a slot past a caller's read deadline.
let nextResourceRetry = 0;
export function resourceRetryDelay(error: unknown, delay: number, remaining: number): number {
	if (!isResourceWindowError(error)) return delay;
	const now = Date.now();
	const at = Math.max(now + 2750 + delay, nextResourceRetry);
	if (at - now < remaining) nextResourceRetry = at + 20;
	return at - now;
}

// Repeated high wall time on small write operations signals possible
// contention. Leave in-flight writes alone and damp only new admissions.
let lastSlowWrite = -Infinity;
let reducedUntil = 0;
export function noteWriteLatency(wallMs: number, sqlMs: number) {
	if (wallMs - sqlMs < 500) return;
	const now = Date.now();
	// Concurrent completions can all reflect the same stall. Require a
	// second operation that started after the first slow one completed.
	const gap = now - wallMs - lastSlowWrite;
	if (gap < 0) return;
	if (gap < 2000) {
		if (now >= reducedUntil)
			console.log(JSON.stringify({ event: 'nimbus.upload_pressure', wallMs, sqlMs }));
		reducedUntil = now + 1000;
	}
	lastSlowWrite = now;
}
export function uploadConcurrency() {
	return Date.now() < reducedUntil || d1OverloadDelay() > 0 ? 4 : 8;
}
