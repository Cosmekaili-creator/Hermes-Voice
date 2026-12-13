import { describe, expect, it } from 'vitest';
import {
	classifyResponseCreated,
	isServerIdlePending,
	SERVER_IDLE_PENDING_MS,
	MAX_CONSECUTIVE_IDLE_CHECKINS,
	type ResponseCreatedInput
} from './idleCheckIn';

const base: ResponseCreatedInput = {
	state: 'listening',
	idleLive: true,
	serverIdlePending: false,
	talkMode: 'handsfree',
	armed: true,
	suppressed: false,
	greetingTurnId: null,
	reportTurnId: null,
	hermesBridgeActive: false,
	userSpeechActive: false
};
const v = (o: Partial<ResponseCreatedInput>) => classifyResponseCreated({ ...base, ...o });

describe('classifyResponseCreated', () => {
	it('accepts a server-initiated response while armed and listening', () => {
		expect(v({})).toBe('accept');
	});

	it('is always "app" when the idle timer is not live (feature off / OpenAI / unarmed connect)', () => {
		for (const state of ['idle', 'listening', 'thinking', 'speaking'] as const) {
			expect(v({ idleLive: false, state })).toBe('app');
		}
		expect(v({ idleLive: false, suppressed: true, armed: false })).toBe('app');
	});

	it('is "app" for any app-started response (thinking / speaking)', () => {
		expect(v({ state: 'thinking' })).toBe('app');
		expect(v({ state: 'speaking' })).toBe('app');
	});

	it('cancels past the cap, when disarmed, in PTT, or while idle', () => {
		expect(v({ suppressed: true })).toBe('cancel');
		expect(v({ armed: false })).toBe('cancel');
		expect(v({ talkMode: 'ptt' })).toBe('cancel');
		expect(v({ state: 'idle' })).toBe('cancel');
	});

	it('rejected timeout then greeting: the greeting response.created is NOT cancelled', () => {
		// A check-in was rejected earlier; later the app starts its own greeting turn.
		// It sets state=thinking and greetingTurnId before response.create, so it stays "app".
		expect(v({ suppressed: true, state: 'thinking', greetingTurnId: 7 })).toBe('app');
		// Even if the state were somehow still listening, an awaited app turn is never cancelled.
		expect(v({ suppressed: true, greetingTurnId: 7 })).toBe('app');
		expect(v({ suppressed: true, reportTurnId: 7 })).toBe('app');
	});

	it('never cancels or adopts while the Hermes bridge is active or the user is speaking', () => {
		expect(v({ hermesBridgeActive: true })).toBe('app');
		expect(v({ userSpeechActive: true })).toBe('app');
	});

	it('cap constant is 2', () => {
		expect(MAX_CONSECUTIVE_IDLE_CHECKINS).toBe(2);
	});

	describe('serverIdlePending (timeout_triggered seen)', () => {
		const p = (o: Partial<ResponseCreatedInput> = {}) => v({ serverIdlePending: true, ...o });

		it('adopts the check-in when armed, listening and free', () => {
			expect(p()).toBe('accept');
		});

		it('pending while a report turn is in flight (state thinking): cancel, report untouched', () => {
			expect(p({ state: 'thinking', reportTurnId: 4 })).toBe('cancel');
			expect(p({ reportTurnId: 4 })).toBe('cancel');
			expect(p({ state: 'thinking', greetingTurnId: 4 })).toBe('cancel');
		});

		it('pending during PTT after a mode switch: cancel', () => {
			expect(p({ talkMode: 'ptt' })).toBe('cancel');
			expect(p({ armed: false, state: 'idle' })).toBe('cancel');
		});

		it('pending while speaking, capped, bridge active or user talking: cancel', () => {
			expect(p({ state: 'speaking' })).toBe('cancel');
			expect(p({ suppressed: true })).toBe('cancel');
			expect(p({ hermesBridgeActive: true })).toBe('cancel');
			expect(p({ userSpeechActive: true })).toBe('cancel');
		});

		it('the announcement outranks the state heuristic, so a report response is never adopted as one', () => {
			// Without the announcement a response in "thinking" is the app's own.
			expect(v({ state: 'thinking', reportTurnId: 4 })).toBe('app');
		});
	});
});

describe('isServerIdlePending', () => {
	it('is true only shortly after the announcement', () => {
		expect(isServerIdlePending(null, 1000)).toBe(false);
		expect(isServerIdlePending(1000, 1000)).toBe(true);
		expect(isServerIdlePending(1000, 1000 + SERVER_IDLE_PENDING_MS - 1)).toBe(true);
		expect(isServerIdlePending(1000, 1000 + SERVER_IDLE_PENDING_MS)).toBe(false);
		expect(isServerIdlePending(2000, 1000)).toBe(false);
	});
});
