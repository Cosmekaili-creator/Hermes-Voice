/**
 * Screen Wake Lock, held only while a conversation is on (policy: wakeLockPolicy.ts).
 * Pattern mirrored from app.steel.coach ScreenWakeLock (visibility re-acquire).
 *
 * The visibility handler re-acquires ONLY while `wanted` is true: after disable() (a deliberate
 * release) a tab coming back to the foreground never takes the lock again.
 */

/** The browser surface the lock needs; injectable so the logic is testable in node. */
export type WakeLockEnv = {
	nav: { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinel> } };
	doc: {
		visibilityState: string;
		addEventListener(type: 'visibilitychange', cb: () => void): void;
	};
};

export function createScreenWakeLock(env?: WakeLockEnv) {
	const navigator: WakeLockEnv['nav'] = env?.nav ?? globalThis.navigator;
	const document: WakeLockEnv['doc'] = env?.doc ?? globalThis.document;
	let sentinel: WakeLockSentinel | null = null;
	let acquireInFlight: Promise<void> | null = null;
	let wanted = false;
	let listenersBound = false;

	async function release() {
		const s = sentinel;
		sentinel = null;
		if (!s || s.released) return;
		try {
			await s.release();
		} catch {
			/* already released by OS */
		}
	}

	async function sync() {
		if (!navigator || !document || !navigator.wakeLock) return;

		const want = wanted && document.visibilityState === 'visible';

		if (!want) {
			if (acquireInFlight) await acquireInFlight;
			await release();
			return;
		}

		if (sentinel && !sentinel.released) return;

		if (acquireInFlight) {
			await acquireInFlight;
			return sync();
		}

		acquireInFlight = (async () => {
			try {
				const next = await navigator.wakeLock!.request('screen');
				if (!(wanted && document.visibilityState === 'visible')) {
					try {
						await next.release();
					} catch {
						/* ignore */
					}
					return;
				}
				sentinel = next;
				next.addEventListener(
					'release',
					() => {
						sentinel = null;
					},
					{ once: true }
				);
			} catch {
				/* NotAllowedError / unsupported — silent */
			}
		})();

		try {
			await acquireInFlight;
		} finally {
			acquireInFlight = null;
		}
	}

	function bindListeners() {
		if (listenersBound) return;
		listenersBound = true;
		document.addEventListener('visibilitychange', () => {
			void sync();
		});
	}

	return {
		/** Hold the screen on (re-acquired on becoming visible again) until disable(). */
		async enable() {
			wanted = true;
			bindListeners();
			await sync();
		},
		/** Release on purpose: the visibility handler will not take the lock back. */
		async disable() {
			wanted = false;
			await sync();
		}
	};
}
