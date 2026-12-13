import { describe, expect, it } from 'vitest';
import {
	MAX_HANDS_FREE_SILENCE_MS,
	MAX_IDLE_CHECKIN_MS,
	MIN_HANDS_FREE_SILENCE_MS,
	MIN_IDLE_CHECKIN_MS
} from '#lib/persona/types.ts';
import {
	handsFreeTurnDetectionFor,
	OPENAI_HANDS_FREE_TURN_DETECTION,
	XAI_HANDS_FREE_TURN_DETECTION
} from './types';

describe('handsFreeTurnDetectionFor', () => {
	it('uses server_vad for OpenAI', () => {
		expect(handsFreeTurnDetectionFor('openai')).toEqual(OPENAI_HANDS_FREE_TURN_DETECTION);
		expect(handsFreeTurnDetectionFor('openai').type).toBe('server_vad');
		expect(handsFreeTurnDetectionFor('openai')).toMatchObject({
			type: 'server_vad',
			threshold: 0.7,
			prefix_padding_ms: 300,
			silence_duration_ms: 1200
		});
	});

	it('uses server_vad with 1200ms silence for xAI', () => {
		expect(handsFreeTurnDetectionFor('xai')).toEqual(XAI_HANDS_FREE_TURN_DETECTION);
		expect(handsFreeTurnDetectionFor('xai')).toMatchObject({
			type: 'server_vad',
			silence_duration_ms: 1200
		});
	});

	it('xAI: no-opts call returns the frozen const BY REFERENCE (default-binding regression lock)', () => {
		expect(handsFreeTurnDetectionFor('xai')).toBe(XAI_HANDS_FREE_TURN_DETECTION);
	});

	it('xAI: {silenceMs: 1200} (the default) also returns the frozen const BY REFERENCE', () => {
		expect(handsFreeTurnDetectionFor('xai', { silenceMs: 1200 })).toBe(
			XAI_HANDS_FREE_TURN_DETECTION
		);
	});

	it('xAI: a non-default override returns silence_duration_ms in the result without mutating the const', () => {
		const before = { ...XAI_HANDS_FREE_TURN_DETECTION };
		const result = handsFreeTurnDetectionFor('xai', { silenceMs: 4500 });
		expect(result).not.toBe(XAI_HANDS_FREE_TURN_DETECTION);
		expect(result).toMatchObject({ type: 'server_vad', silence_duration_ms: 4500 });
		expect(XAI_HANDS_FREE_TURN_DETECTION).toEqual(before);
	});

	it('xAI: clamps an override below the minimum', () => {
		const result = handsFreeTurnDetectionFor('xai', { silenceMs: 1 });
		expect(result).toMatchObject({ silence_duration_ms: MIN_HANDS_FREE_SILENCE_MS });
	});

	it('xAI: clamps an override above the maximum', () => {
		const result = handsFreeTurnDetectionFor('xai', { silenceMs: 999_999 });
		expect(result).toMatchObject({ silence_duration_ms: MAX_HANDS_FREE_SILENCE_MS });
	});

	it('OpenAI: any override still returns the frozen const unchanged, BY REFERENCE', () => {
		expect(handsFreeTurnDetectionFor('openai', { silenceMs: 4500 })).toBe(
			OPENAI_HANDS_FREE_TURN_DETECTION
		);
	});

	describe('idleTimeoutMs', () => {
		it('xAI: absent, undefined and null all keep the frozen const BY REFERENCE', () => {
			expect(handsFreeTurnDetectionFor('xai', {})).toBe(XAI_HANDS_FREE_TURN_DETECTION);
			expect(handsFreeTurnDetectionFor('xai', { idleTimeoutMs: undefined })).toBe(
				XAI_HANDS_FREE_TURN_DETECTION
			);
			expect(handsFreeTurnDetectionFor('xai', { idleTimeoutMs: null })).toBe(
				XAI_HANDS_FREE_TURN_DETECTION
			);
		});

		it('xAI: adds idle_timeout_ms without touching the frozen const', () => {
			const before = { ...XAI_HANDS_FREE_TURN_DETECTION };
			const r = handsFreeTurnDetectionFor('xai', { idleTimeoutMs: 30_000 });
			expect(r).toEqual({ type: 'server_vad', silence_duration_ms: 1200, idle_timeout_ms: 30_000 });
			expect(r).not.toBe(XAI_HANDS_FREE_TURN_DETECTION);
			expect(XAI_HANDS_FREE_TURN_DETECTION).toEqual(before);
			expect('idle_timeout_ms' in XAI_HANDS_FREE_TURN_DETECTION).toBe(false);
		});

		it('xAI: clamps to the persona bounds and rounds', () => {
			expect(handsFreeTurnDetectionFor('xai', { idleTimeoutMs: 1 })).toMatchObject({
				idle_timeout_ms: MIN_IDLE_CHECKIN_MS
			});
			expect(handsFreeTurnDetectionFor('xai', { idleTimeoutMs: 9e9 })).toMatchObject({
				idle_timeout_ms: MAX_IDLE_CHECKIN_MS
			});
			expect(handsFreeTurnDetectionFor('xai', { idleTimeoutMs: 20_000.6 })).toMatchObject({
				idle_timeout_ms: 20_001
			});
		});

		it('xAI: combines with a silence override', () => {
			expect(handsFreeTurnDetectionFor('xai', { silenceMs: 4500, idleTimeoutMs: 40_000 })).toEqual({
				type: 'server_vad',
				silence_duration_ms: 4500,
				idle_timeout_ms: 40_000
			});
		});

		it('OpenAI: ignores it and returns the frozen const BY REFERENCE', () => {
			expect(handsFreeTurnDetectionFor('openai', { idleTimeoutMs: 30_000 })).toBe(
				OPENAI_HANDS_FREE_TURN_DETECTION
			);
		});
	});
});
