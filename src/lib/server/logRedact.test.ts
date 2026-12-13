import { describe, expect, it } from 'vitest';
import { redactForLog } from './logRedact';

describe('redactForLog', () => {
	it('redacts xAI API key shapes', () => {
		const out = redactForLog('upstream said key xai-REPLACE0123456789abcdef is invalid', 400);
		expect(out).toContain('xai-[REDACTED]');
		expect(out).not.toContain('REPLACE0123456789abcdef');
	});

	it('leaves short xai- words alone', () => {
		expect(redactForLog('the xai-client is fine')).toBe('the xai-client is fine');
	});
});
