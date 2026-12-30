import { AsyncMemo } from './async-memo';
import { countMetadataRead, type FillKind } from './latency';
import { settled, valueOf, type Result } from './result';
import { isStoreRecoveryBypassed } from './store-transport';

const NO_TTL = () => 0;

/** Share only the result of overlapping reads, never a request's I/O promise
 * or a value cached beyond the fill. A failed fill is also a completed result:
 * its existing waiters fail together instead of each retrying D1 in turn.
 * A live leader renews a short lease through the D1 retry window. Workers
 * cancels its timers on abandonment, so another caller can take over. */
export class ReadCoalescer<T> {
	private readonly fills: AsyncMemo<Result<T>>;
	constructor(
		private readonly kind?: FillKind,
		private readonly leaseMs = 15_000
	) {
		this.fills = new AsyncMemo<Result<T>>(0, 1000, leaseMs);
	}

	/** Clearing a key makes its waiters reload rather than share the fill. */
	clear(key?: string): void {
		this.fills.clear(key);
	}

	async get(key: string, load: () => Promise<T>): Promise<T> {
		let loaded = false;
		try {
			const fill = (renew?: (until: number) => void) => {
				loaded = true;
				const result = settled(Promise.resolve().then(load));
				if (!renew || this.leaseMs >= 6000) return result;
				// Only the leader schedules work, and only through six seconds even
				// if the database never replies. Waiters poll from their own contexts.
				const until = Date.now() + 6000;
				const timer = setInterval(() => {
					renew(until);
					if (Date.now() + this.leaseMs >= until) clearInterval(timer);
				}, this.leaseMs / 2);
				return result.finally(() => clearInterval(timer));
			};
			// The loopback may have abandoned its leader without settling the
			// lease. Recovery reads independently instead of waiting on it again.
			if (isStoreRecoveryBypassed()) return valueOf(await fill());
			return valueOf(await this.fills.get(key, fill, NO_TTL));
		} finally {
			countMetadataRead(!loaded, this.kind);
		}
	}
}
