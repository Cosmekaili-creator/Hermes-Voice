import { describe, expect, it } from 'vitest';
import { RealtimeConnectError } from '../providers/types';
import {
	CONNECT_ERROR_CODES,
	createErrorStormGuard,
	isBenignCancelError,
	isBenignEmptyCommit,
	isBenignResponseCollision,
	isLikelyInstructionsRejection,
	nextInstructionsRejectionStreak,
	isOffline,
	looksLikeVoiceFieldError,
	sessionErrorForStatus,
	transportErrorCode
} from './sessionErrors';

describe('sessionErrorForStatus', () => {
	it('maps 401 to sessionUnauthorized', () => {
		expect(sessionErrorForStatus(401)).toBe('error.sessionUnauthorized');
	});

	it('maps 403 to sessionForbidden', () => {
		expect(sessionErrorForStatus(403)).toBe('error.sessionForbidden');
	});

	it('maps 429 to sessionRateLimited', () => {
		expect(sessionErrorForStatus(429)).toBe('error.sessionRateLimited');
	});

	it.each([500, 502, 503])('maps %i to sessionUnavailable', (status) => {
		expect(sessionErrorForStatus(status)).toBe('error.sessionUnavailable');
	});

	it.each([400, 404, 418])('maps %i to sessionRequestFailed', (status) => {
		expect(sessionErrorForStatus(status)).toBe('error.sessionRequestFailed');
	});
});

describe('isOffline', () => {
	it('returns false when navigator is unavailable (SSR-safe default)', () => {
		// The node vitest project has no navigator global — this is the real default.
		expect(isOffline()).toBe(false);
	});
});

describe('transportErrorCode', () => {
	it('returns networkFailed when navigator is unavailable (not positively offline)', () => {
		expect(transportErrorCode()).toBe('error.networkFailed');
	});
});

describe('isBenignCancelError', () => {
	it.each([
		'No active response found for conversation',
		'Cancellation failed: no response in progress',
		'NO ACTIVE RESPONSE'
	])('matches %s', (message) => {
		expect(isBenignCancelError(message)).toBe(true);
	});

	it('does not match an unrelated error message', () => {
		expect(isBenignCancelError('Invalid session token')).toBe(false);
	});
});

describe('isBenignResponseCollision', () => {
	it.each([
		'Conversation already has an active response',
		'the conversation already has an active response in progress',
		'ALREADY HAS AN ACTIVE RESPONSE'
	])('matches %s by message text', (message) => {
		expect(isBenignResponseCollision(message)).toBe(true);
	});

	it('matches by error code even with an unrelated message', () => {
		expect(
			isBenignResponseCollision(
				'something else entirely',
				'conversation_already_has_active_response'
			)
		).toBe(true);
	});

	it('does not match an unrelated message with no matching code', () => {
		expect(isBenignResponseCollision('Invalid session token', 'invalid_request')).toBe(false);
	});

	it('does not match when both message and code are absent/unrelated', () => {
		expect(isBenignResponseCollision('rate limited')).toBe(false);
	});

	it('does NOT match a bare "active response" substring without "already has"', () => {
		// Regression guard for the QC finding: the old bare `includes('active response')`
		// check would swallow any provider error whose text happens to contain that phrase —
		// e.g. a genuinely session-breaking "no active response to cancel" race or some
		// unrelated "active response timeout" error — silently treating it as benign instead
		// of surfacing it. Only the specific collision phrasing should match.
		expect(isBenignResponseCollision('ACTIVE RESPONSE in progress')).toBe(false);
		expect(isBenignResponseCollision('active response timeout')).toBe(false);
	});
});

describe('isBenignEmptyCommit', () => {
	it.each([
		'Error committing input audio buffer: buffer too small. Expected at least 100ms of audio',
		'Cannot commit an empty input audio buffer',
		'input_audio_buffer.commit_empty'
	])('matches %s', (message) => {
		expect(isBenignEmptyCommit(message)).toBe(true);
	});

	it('matches by code', () => {
		expect(isBenignEmptyCommit('whatever', 'input_audio_buffer_commit_empty')).toBe(true);
	});

	it('does not match unrelated errors', () => {
		expect(isBenignEmptyCommit('rate limit exceeded')).toBe(false);
		expect(isBenignEmptyCommit('Invalid session token', 'invalid_request')).toBe(false);
	});
});

describe('createErrorStormGuard', () => {
	it('fires on the 3rd error within 60 s, then resets', () => {
		let t = 0;
		const g = createErrorStormGuard({ now: () => t });
		expect(g.note()).toBe(false);
		t = 10_000;
		expect(g.note()).toBe(false);
		t = 20_000;
		expect(g.note()).toBe(true);
		t = 21_000;
		expect(g.note()).toBe(false);
	});

	it('does not fire when errors are spread beyond the window', () => {
		let t = 0;
		const g = createErrorStormGuard({ now: () => t });
		g.note();
		t = 50_000;
		g.note();
		t = 61_000; // first one aged out
		expect(g.note()).toBe(false);
		t = 125_000;
		expect(g.note()).toBe(false);
	});

	it('reset() forgets history', () => {
		const g = createErrorStormGuard({ now: () => 0 });
		g.note();
		g.note();
		g.reset();
		expect(g.note()).toBe(false);
	});
});

describe('connect failure classification (RealtimeConnectError)', () => {
	it('a close without reason maps to the translated websocketClosed key', () => {
		const err = new RealtimeConnectError('websocketClosed', {
			closeCode: 1006,
			afterSessionUpdate: true
		});
		expect(CONNECT_ERROR_CODES[err.message as keyof typeof CONNECT_ERROR_CODES]).toBe(
			'error.websocketClosed'
		);
	});

	it('every client-emitted connect message has a translated key', () => {
		for (const m of [
			'sessionConnectTimeout',
			'websocketError',
			'websocketClosed',
			'websocketFailed',
			'webrtcFailed',
			'webrtcClosed',
			'sdpExchangeFailed',
			'realtimeSessionError'
		]) {
			expect(CONNECT_ERROR_CODES).toHaveProperty(m);
		}
	});

	it('looksLikeVoiceFieldError runs on the close reason carried as the error message', () => {
		expect(
			looksLikeVoiceFieldError(new RealtimeConnectError('invalid voice id', { closeCode: 1008 }))
		).toBe(true);
		expect(
			looksLikeVoiceFieldError(new RealtimeConnectError('websocketClosed', { closeCode: 1006 }))
		).toBe(false);
		expect(looksLikeVoiceFieldError('voice not supported')).toBe(true);
		expect(looksLikeVoiceFieldError(undefined)).toBe(false);
	});
});

describe('isLikelyInstructionsRejection', () => {
	const rej = (code: number | undefined, after: boolean) =>
		new RealtimeConnectError('websocketClosed', { closeCode: code, afterSessionUpdate: after });

	it('xAI + 1006 after the session.update: yes', () => {
		expect(isLikelyInstructionsRejection(rej(1006, true), 'xai')).toBe(true);
	});
	it('a 1006 before the session.update went out (handshake refused) is a transport failure', () => {
		expect(isLikelyInstructionsRejection(rej(1006, false), 'xai')).toBe(false);
	});
	it('other close codes, a missing code, or other providers: no', () => {
		expect(isLikelyInstructionsRejection(rej(1011, true), 'xai')).toBe(false);
		expect(isLikelyInstructionsRejection(rej(undefined, true), 'xai')).toBe(false);
		expect(isLikelyInstructionsRejection(rej(1006, true), 'openai')).toBe(false);
	});
	it('plain errors and non-errors: no', () => {
		expect(isLikelyInstructionsRejection(new Error('websocketClosed'), 'xai')).toBe(false);
		expect(isLikelyInstructionsRejection(undefined, 'xai')).toBe(false);
	});
});

describe('nextInstructionsRejectionStreak', () => {
	const rej = new RealtimeConnectError('websocketClosed', {
		closeCode: 1006,
		afterSessionUpdate: true
	});
	it('the first match is a normal transport failure, the second consecutive one finalizes', () => {
		const a = nextInstructionsRejectionStreak(rej, 'xai', 0, true);
		expect(a).toEqual({ streak: 1, finalize: false });
		expect(nextInstructionsRejectionStreak(rej, 'xai', a.streak, true)).toEqual({
			streak: 2,
			finalize: true
		});
	});
	it('a non-matching error resets the streak', () => {
		expect(nextInstructionsRejectionStreak(new Error('x'), 'xai', 1, true)).toEqual({
			streak: 0,
			finalize: false
		});
	});
	it('never a rejection while the browser is offline', () => {
		expect(nextInstructionsRejectionStreak(rej, 'xai', 1, false)).toEqual({
			streak: 0,
			finalize: false
		});
	});
});
