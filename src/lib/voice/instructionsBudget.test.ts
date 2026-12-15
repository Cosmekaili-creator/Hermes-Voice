import { describe, expect, it } from 'vitest';
import { INSTRUCTIONS_SOFT_WARN_CHARS, instructionsSizeWarning } from './instructionsBudget';

describe('instructionsSizeWarning', () => {
	it('is not over at exactly the soft limit, over one char above', () => {
		expect(instructionsSizeWarning('a'.repeat(INSTRUCTIONS_SOFT_WARN_CHARS)).over).toBe(false);
		expect(instructionsSizeWarning('a'.repeat(INSTRUCTIONS_SOFT_WARN_CHARS + 1)).over).toBe(true);
	});

	it('reports characters and UTF-8 bytes (accented text is wider than its char count)', () => {
		const r = instructionsSizeWarning('é'.repeat(100));
		expect(r.chars).toBe(100);
		expect(r.bytes).toBe(200);
		expect(r.over).toBe(false);
	});

	it('an empty string is fine', () => {
		expect(instructionsSizeWarning('')).toEqual({ chars: 0, bytes: 0, over: false });
	});

	it('returns sizes only, never the text', () => {
		const r = instructionsSizeWarning('SECRET persona text');
		expect(Object.keys(r).sort()).toEqual(['bytes', 'chars', 'over']);
	});
});
