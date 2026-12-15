/**
 * Soft size check for the realtime `instructions` string (client-safe, pure).
 *
 * Background: a 2026-12-13 observation suggested xAI closes the socket (1006) for instructions
 * above roughly 1,000-1,100 tokens. The 2026-12-15 probes (fr/es/en, up to 267 kB, real
 * `session.update` shape) could not reproduce any limit, so nothing is enforced or moved around:
 * this is only an early-warning breadcrumb in the console (sizes, never content) so a future
 * rejection can be correlated with a large prompt. See `isLikelyInstructionsRejection`
 * (sessionErrors.ts) for the reaction to an actual rejection.
 */

/** Characters above which a connect logs a "large instructions" warning. Conservative on purpose. */
export const INSTRUCTIONS_SOFT_WARN_CHARS = 3000;

export type InstructionsSize = { chars: number; bytes: number; over: boolean };

export function instructionsSizeWarning(text: string): InstructionsSize {
	const bytes =
		typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).length : text.length;
	return { chars: text.length, bytes, over: text.length > INSTRUCTIONS_SOFT_WARN_CHARS };
}
