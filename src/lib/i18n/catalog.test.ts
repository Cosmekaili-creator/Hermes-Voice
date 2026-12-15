import { describe, expect, it } from 'vitest';
import { catalog } from './catalog';
import { LOCALES } from './types';

function keysWithAssistantToken(messages: Record<string, string>): Set<string> {
	const keys = new Set<string>();
	for (const [key, value] of Object.entries(messages)) {
		if (value.includes('{assistant}')) keys.add(key);
	}
	return keys;
}

describe('locale catalogs', () => {
	it('have an identical key set across en/fr/es', () => {
		const [first, ...rest] = LOCALES;
		const baseline = new Set(Object.keys(catalog[first!]));
		for (const locale of rest) {
			expect(new Set(Object.keys(catalog[locale]))).toEqual(baseline);
		}
	});

	it('use the {assistant} token in an identical set of keys across en/fr/es', () => {
		const [first, ...rest] = LOCALES;
		const baseline = keysWithAssistantToken(catalog[first!]);
		expect(baseline.size).toBeGreaterThan(0);
		for (const locale of rest) {
			expect(keysWithAssistantToken(catalog[locale])).toEqual(baseline);
		}
	});
});

describe('connection lifecycle messages', () => {
	it('status.paused exists in every locale and is a plain, non-empty string', () => {
		for (const locale of LOCALES) {
			const text = catalog[locale]['status.paused'];
			expect(typeof text).toBe('string');
			expect(text.length).toBeGreaterThan(0);
			expect(text).not.toContain('{assistant}');
		}
	});
});

describe('instructions rejection message', () => {
	it('error.sessionSetupRejected exists in every locale and is distinct from the generic connection errors', () => {
		for (const locale of LOCALES) {
			const text = catalog[locale]['error.sessionSetupRejected'];
			expect(text.length).toBeGreaterThan(0);
			expect(text).not.toBe(catalog[locale]['error.connectionLost']);
			expect(text).not.toContain('{assistant}');
		}
	});
});
