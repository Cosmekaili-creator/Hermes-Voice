/**
 * Connection lifecycle (H3) — when to give the realtime connection up and when to bring it back.
 * Pure policy + timers, no DOM, no Svelte (node-testable with fake timers). voiceSession wires
 * the real side effects through `deps`.
 *
 * Rules:
 * - Idle close: the page has been QUIESCENT (idle, nothing pending, hands-free not armed) for
 *   IDLE_CLOSE_MS while visible -> close the connection. No message; the next tap reconnects.
 * - Hands-free away: armed, listening and nobody speaking for HANDSFREE_AWAY_MS (counted from the
 *   latest of user speech / assistant turn end / arming) -> end the conversation (memory
 *   flush) and close; status "Paused".
 * - Hidden: after HIDDEN_GRACE_MS hidden the connection is closed (a conversation is ended
 *   first, a reply being spoken/thought is allowed to finish, capped at HIDDEN_SPEAKING_CAP_MS).
 *   A short app switch inside the grace costs nothing. If the browser froze our timers (iOS) and
 *   the page comes back after the grace without a suspend, it is suspended and resumed fresh.
 * - Resume: hidden suspensions resume on `visible()` only; idle/away ones on any interaction
 *   (pointer/key/focus) or `visible()`. Resuming re-warms a fresh connection.
 *
 * Suspend order is fixed: endConversation (if in conversation) -> flush -> closeTransport ->
 * suspended = true -> `onSuspend` listeners (the hook where battery work will go).
 */

export const IDLE_CLOSE_MS = 180_000;
export const HIDDEN_GRACE_MS = 10_000;
export const HIDDEN_SPEAKING_CAP_MS = 60_000;
export const HANDSFREE_AWAY_MS = 300_000;
export const LIFECYCLE_TICK_MS = 15_000;
/** While hidden and a reply is still being spoken/thought, how often to look again. */
const HIDDEN_POLL_MS = 1_000;

export type SuspendReason = 'idle' | 'away' | 'hidden';

export type LifecycleSnapshot = {
	/** idle, not busy, hands-free not armed, nothing in flight (connect, reconnect, report claim...). */
	quiescent: boolean;
	/** listening / thinking / speaking, or hands-free armed. */
	inConversation: boolean;
	state: 'idle' | 'listening' | 'thinking' | 'speaking';
	handsfreeArmed: boolean;
	userSpeechActive: boolean;
	/** Latest of: user speech, assistant turn end, hands-free arming (ms epoch). */
	lastActivityAt: number;
};

export type TickDecision = 'none' | 'suspend-idle' | 'disarm-away';

export type TickConfig = { idleCloseMs: number; awayMs: number };

const DEFAULT_TICK_CONFIG: TickConfig = { idleCloseMs: IDLE_CLOSE_MS, awayMs: HANDSFREE_AWAY_MS };

/** What the periodic check should do. Pure. */
export function decideTick(
	snapshot: LifecycleSnapshot,
	now: number,
	quiescentSince: number | null,
	cfg: TickConfig = DEFAULT_TICK_CONFIG
): TickDecision {
	if (
		snapshot.handsfreeArmed &&
		// Armed but sitting idle (stuck: a failed rearm, a swallowed turn end) is away too.
		(snapshot.state === 'listening' || snapshot.state === 'idle') &&
		!snapshot.userSpeechActive &&
		now - snapshot.lastActivityAt >= cfg.awayMs
	) {
		return 'disarm-away';
	}
	if (snapshot.quiescent && quiescentSince !== null && now - quiescentSince >= cfg.idleCloseMs) {
		return 'suspend-idle';
	}
	return 'none';
}

export type LifecycleListener = {
	onSuspend?: (reason: SuspendReason) => void;
	onResume?: (reason: SuspendReason) => void;
};

export type LifecycleDeps = {
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => unknown;
	clearTimeout: (id: unknown) => void;
	setInterval: (fn: () => void, ms: number) => unknown;
	clearInterval: (id: unknown) => void;
	snapshot: () => LifecycleSnapshot;
	/** End the running conversation (memory review, stop playback/capture, back to idle). */
	endConversation: (reason: SuspendReason) => void;
	/** Send pending memory notes now (idempotent). */
	flush: (reason: SuspendReason) => void;
	/** Close the realtime client and abandon connects in flight. */
	closeTransport: (reason: SuspendReason) => void;
	/** Bring a fresh connection up after a resume. */
	rewarm: (reason: SuspendReason) => void;
};

export type ConnectionLifecycle = {
	/** Activity happened (turn ended, tap, ...): restart the idle clock. */
	touch(): void;
	hidden(): void;
	visible(): void;
	/** Pointer / key / focus: resumes an idle or away suspension. */
	interaction(): void;
	readonly suspended: boolean;
	readonly reason: SuspendReason | null;
	subscribe(listener: LifecycleListener): () => void;
	dispose(): void;
};

export function createConnectionLifecycle(deps: LifecycleDeps): ConnectionLifecycle {
	let suspended = false;
	let reason: SuspendReason | null = null;
	let isHidden = false;
	let hiddenAt = 0;
	let quiescentSince: number | null = null;
	let tickId: unknown = null;
	let hiddenTimerId: unknown = null;
	let disposed = false;
	const listeners = new Set<LifecycleListener>();

	function notify(kind: 'onSuspend' | 'onResume', r: SuspendReason) {
		for (const l of [...listeners]) {
			try {
				l[kind]?.(r);
			} catch (err) {
				console.error('connectionLifecycle listener failed', err);
			}
		}
	}

	function stopTick() {
		if (tickId !== null) {
			deps.clearInterval(tickId);
			tickId = null;
		}
	}

	function clearHiddenTimer() {
		if (hiddenTimerId !== null) {
			deps.clearTimeout(hiddenTimerId);
			hiddenTimerId = null;
		}
	}

	function onTick() {
		if (disposed || suspended || isHidden) return;
		const now = deps.now();
		const snap = deps.snapshot();
		if (snap.quiescent) {
			if (quiescentSince === null) quiescentSince = now;
		} else {
			quiescentSince = null;
		}
		const decision = decideTick(snap, now, quiescentSince);
		if (decision === 'disarm-away') suspend('away');
		else if (decision === 'suspend-idle') suspend('idle');
	}

	/** (Re)start the clock: the idle window counts from now, ticks every LIFECYCLE_TICK_MS after. */
	function startClock() {
		stopTick();
		if (disposed || suspended || isHidden) return;
		quiescentSince = deps.snapshot().quiescent ? deps.now() : null;
		tickId = deps.setInterval(onTick, LIFECYCLE_TICK_MS);
	}

	function suspend(next: SuspendReason) {
		if (disposed) return;
		stopTick();
		clearHiddenTimer();
		if (suspended) {
			// Already closed: only upgrade the reason (an idle close followed by hiding), never close twice.
			if (next === 'hidden' && reason !== 'hidden') {
				reason = 'hidden';
				notify('onSuspend', 'hidden');
			}
			return;
		}
		if (deps.snapshot().inConversation) deps.endConversation(next);
		deps.flush(next);
		deps.closeTransport(next);
		suspended = true;
		reason = next;
		quiescentSince = null;
		notify('onSuspend', next);
	}

	function resume() {
		if (!suspended || disposed) return;
		const was = reason ?? 'idle';
		suspended = false;
		reason = null;
		startClock();
		notify('onResume', was);
		deps.rewarm(was);
	}

	/** Hidden-tab check: after the grace, suspend — but let a spoken/thought reply finish (capped). */
	function hiddenCheck() {
		hiddenTimerId = null;
		if (disposed || suspended || !isHidden) return;
		const snap = deps.snapshot();
		const busyReply = snap.state === 'speaking' || snap.state === 'thinking';
		if (busyReply && deps.now() - hiddenAt < HIDDEN_SPEAKING_CAP_MS) {
			hiddenTimerId = deps.setTimeout(hiddenCheck, HIDDEN_POLL_MS);
			return;
		}
		suspend('hidden');
	}

	startClock();

	return {
		touch() {
			if (disposed || suspended) return;
			startClock();
		},
		hidden() {
			if (disposed || isHidden) return;
			isHidden = true;
			hiddenAt = deps.now();
			stopTick();
			clearHiddenTimer();
			if (suspended) {
				if (reason !== 'hidden') {
					reason = 'hidden';
					notify('onSuspend', 'hidden');
				}
				return;
			}
			hiddenTimerId = deps.setTimeout(hiddenCheck, HIDDEN_GRACE_MS);
		},
		visible() {
			if (disposed) return;
			const wasHidden = isHidden;
			isHidden = false;
			const hiddenFor = wasHidden ? deps.now() - hiddenAt : 0;
			clearHiddenTimer();
			if (suspended) {
				resume();
				return;
			}
			if (wasHidden && hiddenFor >= HIDDEN_GRACE_MS) {
				// The browser froze our timers while hidden (iOS): the grace passed without a suspend.
				// Treat it as one, then come back fresh.
				suspend('hidden');
				resume();
				return;
			}
			startClock();
		},
		interaction() {
			if (disposed || !suspended || isHidden) return;
			if (reason === 'hidden') return;
			resume();
		},
		get suspended() {
			return suspended;
		},
		get reason() {
			return reason;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		dispose() {
			disposed = true;
			stopTick();
			clearHiddenTimer();
			listeners.clear();
		}
	};
}
