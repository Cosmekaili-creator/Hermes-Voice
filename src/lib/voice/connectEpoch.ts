/**
 * Connect epoch (RT-6): a late-finishing connect must not leave an orphan session.
 *
 * `ensureRealtime()` awaits several things (mint, socket handshake, notes injection). If the
 * page meanwhile moved on — a reconnect timed out and was abandoned, the user hit Reconnect,
 * the tab was suspended, the page was destroyed — the connect that eventually completes would
 * install a live client nobody owns (an open xAI session that bills and talks to nobody).
 * Each connect takes an epoch number; anything that abandons connects calls `invalidate()`;
 * the connect then passes its fresh client through `adopt()`, which closes it and throws
 * `SupersededError` when the epoch is stale.
 */

export class SupersededError extends Error {
	constructor() {
		super('superseded');
		this.name = 'SupersededError';
	}
}

export function isSupersededError(err: unknown): err is SupersededError {
	return err instanceof SupersededError;
}

export type ConnectEpoch = {
	/** Start a connect: returns its epoch number. */
	begin(): number;
	/** Abandon every connect begun so far. */
	invalidate(): void;
	isCurrent(n: number): boolean;
	/** Return `value` untouched when `n` is current; otherwise close it and throw SupersededError. */
	adopt<T extends { close(): void }>(n: number, value: T): T;
};

export function createConnectEpoch(): ConnectEpoch {
	let current = 0;
	return {
		begin() {
			return ++current;
		},
		invalidate() {
			current += 1;
		},
		isCurrent(n) {
			return n === current;
		},
		adopt(n, value) {
			if (n === current) return value;
			try {
				value.close();
			} catch {
				/* ignore */
			}
			throw new SupersededError();
		}
	};
}
