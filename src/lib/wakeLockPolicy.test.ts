import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWakeLockController, shouldHoldWakeLock, WAKE_LOCK_GRACE_MS } from './wakeLockPolicy';

describe('shouldHoldWakeLock', () => {
	const base = { inConversation: false, lastConversationEndedAt: null, suspended: false };
	it('holds during a conversation', () => {
		expect(shouldHoldWakeLock({ ...base, inConversation: true }, 1000)).toBe(true);
	});
	it('does not hold when no conversation ever happened', () => {
		expect(shouldHoldWakeLock(base, 1000)).toBe(false);
	});
	it('holds for the grace after the conversation ends, then releases', () => {
		const input = { ...base, lastConversationEndedAt: 1000 };
		expect(shouldHoldWakeLock(input, 1000 + WAKE_LOCK_GRACE_MS - 1)).toBe(true);
		expect(shouldHoldWakeLock(input, 1000 + WAKE_LOCK_GRACE_MS)).toBe(false);
	});
	it('never holds while suspended, even in a conversation or within the grace', () => {
		expect(shouldHoldWakeLock({ ...base, inConversation: true, suspended: true }, 1)).toBe(false);
		expect(shouldHoldWakeLock({ ...base, lastConversationEndedAt: 1, suspended: true }, 2)).toBe(
			false
		);
	});
});

describe('createWakeLockController', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});
	afterEach(() => vi.useRealTimers());

	function make() {
		const calls: boolean[] = [];
		const c = createWakeLockController({
			now: () => Date.now(),
			setTimeout: (fn, ms) => setTimeout(fn, ms),
			clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
			hold: (w) => calls.push(w)
		});
		return { c, calls };
	}

	it('takes the lock on conversation start, keeps it 30 s after the end, then releases', () => {
		const { c, calls } = make();
		c.update({ inConversation: false, suspended: false });
		expect(calls).toEqual([]);
		c.update({ inConversation: true, suspended: false });
		expect(calls).toEqual([true]);
		c.update({ inConversation: false, suspended: false });
		vi.advanceTimersByTime(WAKE_LOCK_GRACE_MS - 1);
		expect(calls).toEqual([true]);
		vi.advanceTimersByTime(1);
		expect(calls).toEqual([true, false]);
	});

	it('a new conversation inside the grace cancels the pending release', () => {
		const { c, calls } = make();
		c.update({ inConversation: true, suspended: false });
		c.update({ inConversation: false, suspended: false });
		vi.advanceTimersByTime(10_000);
		c.update({ inConversation: true, suspended: false });
		vi.advanceTimersByTime(WAKE_LOCK_GRACE_MS * 2);
		expect(calls).toEqual([true]);
	});

	it('releases at once on suspend and does not re-take it on resume within the old grace', () => {
		const { c, calls } = make();
		c.update({ inConversation: true, suspended: false });
		c.update({ inConversation: false, suspended: false });
		c.update({ inConversation: false, suspended: true });
		expect(calls).toEqual([true, false]);
		vi.advanceTimersByTime(5_000);
		c.update({ inConversation: false, suspended: false });
		expect(calls).toEqual([true, false]);
	});

	it('dispose releases and stops the timer', () => {
		const { c, calls } = make();
		c.update({ inConversation: true, suspended: false });
		c.dispose();
		expect(calls).toEqual([true, false]);
		vi.advanceTimersByTime(WAKE_LOCK_GRACE_MS * 2);
		expect(calls).toEqual([true, false]);
	});
});
