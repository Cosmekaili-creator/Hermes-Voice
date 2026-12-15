import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createConnectionLifecycle,
	decideTick,
	HANDSFREE_AWAY_MS,
	HIDDEN_GRACE_MS,
	HIDDEN_SPEAKING_CAP_MS,
	IDLE_CLOSE_MS,
	type LifecycleSnapshot
} from './connectionLifecycle';

const QUIET: LifecycleSnapshot = {
	quiescent: true,
	inConversation: false,
	state: 'idle',
	handsfreeArmed: false,
	userSpeechActive: false,
	lastActivityAt: 0
};

function harness(initial: Partial<LifecycleSnapshot> = {}) {
	const snap: LifecycleSnapshot = { ...QUIET, ...initial };
	const calls: string[] = [];
	const lc = createConnectionLifecycle({
		now: () => Date.now(),
		setTimeout: (fn, ms) => setTimeout(fn, ms),
		clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
		setInterval: (fn, ms) => setInterval(fn, ms),
		clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
		snapshot: () => snap,
		endConversation: (r) => calls.push(`endConversation:${r}`),
		flush: (r) => calls.push(`flush:${r}`),
		closeTransport: (r) => calls.push(`close:${r}`),
		rewarm: (r) => calls.push(`rewarm:${r}`)
	});
	const suspends: string[] = [];
	const resumes: string[] = [];
	lc.subscribe({ onSuspend: (r) => suspends.push(r), onResume: (r) => resumes.push(r) });
	return { lc, snap, calls, suspends, resumes };
}

const sec = (n: number) => n * 1000;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
});
afterEach(() => {
	vi.useRealTimers();
});

describe('idle close', () => {
	it('closes at 180 s, not at 179 s', () => {
		const { calls, suspends } = harness();
		vi.advanceTimersByTime(sec(165));
		expect(calls).toEqual([]);
		vi.advanceTimersByTime(sec(14)); // 179 s
		expect(calls).toEqual([]);
		vi.advanceTimersByTime(sec(1)); // 180 s
		expect(calls).toEqual(['flush:idle', 'close:idle']);
		expect(suspends).toEqual(['idle']);
		expect(IDLE_CLOSE_MS).toBe(180_000);
	});

	it('a touch at 100 s moves the close to 280 s', () => {
		const { lc, calls } = harness();
		vi.advanceTimersByTime(sec(100));
		lc.touch();
		vi.advanceTimersByTime(sec(179));
		expect(calls).toEqual([]);
		vi.advanceTimersByTime(sec(1));
		expect(calls).toEqual(['flush:idle', 'close:idle']);
	});

	it('busy until 200 s: the clock starts when activity ends (touch at 200 s) -> close at 380 s', () => {
		const { lc, snap, calls } = harness({ quiescent: false, state: 'thinking' });
		vi.advanceTimersByTime(sec(200));
		expect(calls).toEqual([]);
		snap.quiescent = true;
		snap.state = 'idle';
		lc.touch(); // response.done
		vi.advanceTimersByTime(sec(179));
		expect(calls).toEqual([]);
		vi.advanceTimersByTime(sec(1));
		expect(calls).toEqual(['flush:idle', 'close:idle']);
	});

	it('without a touch the tick still notices quiescence within one tick', () => {
		const { snap, calls } = harness({ quiescent: false, state: 'thinking' });
		vi.advanceTimersByTime(sec(200));
		snap.quiescent = true;
		snap.state = 'idle';
		vi.advanceTimersByTime(sec(15 + 180));
		expect(calls).toEqual(['flush:idle', 'close:idle']);
	});

	it('never closes while not quiescent', () => {
		const { calls } = harness({ quiescent: false });
		vi.advanceTimersByTime(sec(1000));
		expect(calls).toEqual([]);
	});
});

describe('suspend order and resume', () => {
	it('interaction after an idle close resumes once (rewarm), the second is a no-op', () => {
		const { lc, calls, resumes } = harness();
		vi.advanceTimersByTime(sec(180));
		expect(lc.suspended).toBe(true);
		expect(lc.reason).toBe('idle');
		lc.interaction();
		expect(lc.suspended).toBe(false);
		expect(calls.filter((c) => c.startsWith('rewarm'))).toEqual(['rewarm:idle']);
		lc.interaction();
		expect(calls.filter((c) => c.startsWith('rewarm'))).toHaveLength(1);
		expect(resumes).toEqual(['idle']);
	});

	it('after a resume the idle clock runs again', () => {
		const { lc, calls } = harness();
		vi.advanceTimersByTime(sec(180));
		lc.interaction();
		calls.length = 0;
		vi.advanceTimersByTime(sec(180));
		expect(calls).toEqual(['flush:idle', 'close:idle']);
	});

	it('ticks while suspended never rewarm or close again', () => {
		const { calls } = harness();
		vi.advanceTimersByTime(sec(180));
		calls.length = 0;
		vi.advanceTimersByTime(sec(600));
		expect(calls).toEqual([]);
	});
});

describe('hidden tab', () => {
	it('quiescent + hidden: nothing until the 10 s grace, then flush + close', () => {
		const { lc, calls, suspends } = harness();
		lc.hidden();
		vi.advanceTimersByTime(HIDDEN_GRACE_MS - 1);
		expect(calls).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(calls).toEqual(['flush:hidden', 'close:hidden']);
		expect(suspends).toEqual(['hidden']);
	});

	it('in conversation + hidden: after 10 s endConversation, flush, close (in that order)', () => {
		const { lc, calls } = harness({
			quiescent: false,
			inConversation: true,
			state: 'listening',
			handsfreeArmed: true
		});
		lc.hidden();
		vi.advanceTimersByTime(HIDDEN_GRACE_MS - 1);
		expect(calls).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(calls).toEqual(['endConversation:hidden', 'flush:hidden', 'close:hidden']);
	});

	it('hidden then visible inside the grace: no close', () => {
		const { lc, calls } = harness();
		lc.hidden();
		vi.advanceTimersByTime(sec(5));
		lc.visible();
		vi.advanceTimersByTime(sec(60));
		expect(calls).toEqual([]);
		expect(lc.suspended).toBe(false);
	});

	it('speaking while hidden: deferred until the reply settles', () => {
		const { lc, snap, calls } = harness({
			quiescent: false,
			inConversation: true,
			state: 'speaking'
		});
		lc.hidden();
		vi.advanceTimersByTime(sec(30));
		expect(calls).toEqual([]);
		snap.state = 'idle';
		snap.inConversation = false;
		snap.quiescent = true;
		vi.advanceTimersByTime(sec(1));
		expect(calls).toEqual(['flush:hidden', 'close:hidden']);
	});

	it('speaking while hidden: capped at 60 s', () => {
		const { lc, calls } = harness({ quiescent: false, inConversation: true, state: 'speaking' });
		lc.hidden();
		vi.advanceTimersByTime(HIDDEN_SPEAKING_CAP_MS - 1000);
		expect(calls).toEqual([]);
		vi.advanceTimersByTime(sec(1));
		expect(calls).toEqual(['endConversation:hidden', 'flush:hidden', 'close:hidden']);
	});

	it('iOS freeze: visible() long after hiding with no timer run -> suspend then exactly one rewarm', () => {
		const { lc, calls } = harness();
		lc.hidden();
		// Time passes but the page's timers did not run (frozen): move the clock only.
		vi.setSystemTime(Date.now() + sec(30));
		lc.visible();
		expect(calls).toEqual(['flush:hidden', 'close:hidden', 'rewarm:hidden']);
		expect(lc.suspended).toBe(false);
	});

	it('visible after a hidden suspension: one rewarm; ticks while suspended never rewarm', () => {
		const { lc, calls } = harness();
		lc.hidden();
		vi.advanceTimersByTime(HIDDEN_GRACE_MS);
		vi.advanceTimersByTime(sec(600));
		expect(calls).toEqual(['flush:hidden', 'close:hidden']);
		lc.visible();
		expect(calls.filter((c) => c.startsWith('rewarm'))).toEqual(['rewarm:hidden']);
	});

	it('interaction while hidden-suspended does not resume', () => {
		const { lc, calls } = harness();
		lc.hidden();
		vi.advanceTimersByTime(HIDDEN_GRACE_MS);
		lc.interaction();
		expect(lc.suspended).toBe(true);
		expect(calls.some((c) => c.startsWith('rewarm'))).toBe(false);
	});

	it('idle-suspended then hidden: no second close, reason upgraded and re-notified', () => {
		const { lc, calls, suspends } = harness();
		vi.advanceTimersByTime(sec(180));
		calls.length = 0;
		lc.hidden();
		vi.advanceTimersByTime(sec(60));
		expect(calls).toEqual([]);
		expect(lc.reason).toBe('hidden');
		expect(suspends).toEqual(['idle', 'hidden']);
		// An interaction must not resume a hidden suspension.
		lc.interaction();
		expect(lc.suspended).toBe(true);
	});
});

describe('hands-free away', () => {
	it('is flat 300 s after the latest stamp: not before, then endConversation, flush, close', () => {
		const t0 = Date.now();
		const { calls, suspends } = harness({
			quiescent: false,
			inConversation: true,
			state: 'listening',
			handsfreeArmed: true,
			lastActivityAt: t0
		});
		vi.advanceTimersByTime(HANDSFREE_AWAY_MS - sec(15));
		expect(calls).toEqual([]);
		vi.advanceTimersByTime(sec(15));
		expect(calls).toEqual(['endConversation:away', 'flush:away', 'close:away']);
		expect(suspends).toEqual(['away']);
	});

	it('away resumes on interaction', () => {
		const { lc } = harness({
			quiescent: false,
			inConversation: true,
			state: 'listening',
			handsfreeArmed: true,
			lastActivityAt: Date.now()
		});
		vi.advanceTimersByTime(HANDSFREE_AWAY_MS);
		expect(lc.reason).toBe('away');
		lc.interaction();
		expect(lc.suspended).toBe(false);
	});
});

describe('decideTick', () => {
	const armed: LifecycleSnapshot = {
		quiescent: false,
		inConversation: true,
		state: 'listening',
		handsfreeArmed: true,
		userSpeechActive: false,
		lastActivityAt: 0
	};
	it('disarm-away only for armed + listening + silent past the threshold', () => {
		expect(decideTick(armed, HANDSFREE_AWAY_MS - 1, null)).toBe('none');
		expect(decideTick(armed, HANDSFREE_AWAY_MS, null)).toBe('disarm-away');
	});
	it('armed but stuck idle counts as away after the same threshold', () => {
		const stuck = { ...armed, state: 'idle' as const };
		expect(decideTick(stuck, HANDSFREE_AWAY_MS - 1, null)).toBe('none');
		expect(decideTick(stuck, HANDSFREE_AWAY_MS, null)).toBe('disarm-away');
	});
	it('never while the user is speaking or while thinking/speaking', () => {
		expect(decideTick({ ...armed, userSpeechActive: true }, 10 * HANDSFREE_AWAY_MS, null)).toBe(
			'none'
		);
		expect(decideTick({ ...armed, state: 'thinking' }, 10 * HANDSFREE_AWAY_MS, null)).toBe('none');
		expect(decideTick({ ...armed, state: 'speaking' }, 10 * HANDSFREE_AWAY_MS, null)).toBe('none');
	});
	it('not armed: never away', () => {
		expect(decideTick({ ...armed, handsfreeArmed: false }, 10 * HANDSFREE_AWAY_MS, null)).toBe(
			'none'
		);
	});
	it('suspend-idle needs quiescence for the full window', () => {
		expect(decideTick(QUIET, IDLE_CLOSE_MS - 1, 0)).toBe('none');
		expect(decideTick(QUIET, IDLE_CLOSE_MS, 0)).toBe('suspend-idle');
		expect(decideTick(QUIET, IDLE_CLOSE_MS * 2, null)).toBe('none');
		expect(decideTick({ ...QUIET, quiescent: false }, IDLE_CLOSE_MS * 2, 0)).toBe('none');
	});
});

describe('dispose', () => {
	it('clears all timers and ignores later calls', () => {
		const { lc, calls } = harness();
		lc.hidden();
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		lc.dispose();
		expect(vi.getTimerCount()).toBe(0);
		lc.visible();
		lc.touch();
		vi.advanceTimersByTime(sec(1000));
		expect(calls).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
});
