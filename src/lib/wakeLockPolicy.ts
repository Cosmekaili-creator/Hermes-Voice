/**
 * When the screen wake lock is held (battery): only while a conversation is on, plus a short
 * grace after it ends (the user is probably about to talk again), never while the connection
 * lifecycle has the page suspended. Pure policy + one small timer controller, node-testable.
 */

export const WAKE_LOCK_GRACE_MS = 30_000;

export type WakeLockInput = {
	inConversation: boolean;
	/** ms epoch when the last conversation ended; null if none has yet. */
	lastConversationEndedAt: number | null;
	/** Lifecycle suspended (idle / away / hidden): release immediately, no grace. */
	suspended: boolean;
};

export function shouldHoldWakeLock(input: WakeLockInput, now: number): boolean {
	if (input.suspended) return false;
	if (input.inConversation) return true;
	if (input.lastConversationEndedAt === null) return false;
	return now - input.lastConversationEndedAt < WAKE_LOCK_GRACE_MS;
}

export type WakeLockControllerDeps = {
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => unknown;
	clearTimeout: (id: unknown) => void;
	/** Take (true) or release (false) the lock; called only when the decision changes. */
	hold: (want: boolean) => void;
};

/** Feeds `update()` the conversation facts; calls `hold` on changes and schedules the grace expiry. */
export function createWakeLockController(deps: WakeLockControllerDeps) {
	let inConversation = false;
	let suspended = false;
	let endedAt: number | null = null;
	let holding = false;
	let timer: unknown = null;

	function clearTimer() {
		if (timer !== null) {
			deps.clearTimeout(timer);
			timer = null;
		}
	}

	function evaluate() {
		clearTimer();
		const now = deps.now();
		const want = shouldHoldWakeLock(
			{ inConversation, lastConversationEndedAt: endedAt, suspended },
			now
		);
		if (want !== holding) {
			holding = want;
			deps.hold(want);
		}
		if (want && !inConversation && endedAt !== null) {
			// In the grace window: look again when it runs out.
			timer = deps.setTimeout(
				() => {
					timer = null;
					evaluate();
				},
				Math.max(0, WAKE_LOCK_GRACE_MS - (now - endedAt))
			);
		}
	}

	return {
		update(next: { inConversation: boolean; suspended: boolean }) {
			if (inConversation && !next.inConversation) endedAt = deps.now();
			if (!inConversation && next.inConversation) endedAt = null;
			// A suspension ends the grace: coming back later does not re-take the lock.
			if (next.suspended) endedAt = null;
			inConversation = next.inConversation;
			suspended = next.suspended;
			evaluate();
		},
		/** Component teardown: release now and stop the timer. */
		dispose() {
			clearTimer();
			if (holding) {
				holding = false;
				deps.hold(false);
			}
		}
	};
}
