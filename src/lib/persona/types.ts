import { isLocale, type Locale } from '#lib/i18n/types.ts';

/**
 * Voice persona — per-binding presentation/behavior overrides layered on top of the
 * default Hermes persona. Client-safe: no `$env`, no server imports. Persona is NOT a
 * secret (see bindings.server.ts) — it is safe to ship to the browser via page data.
 */

export type VoicePersona = {
	assistantName: string;
	addressName: string;
	formalAddress: boolean;
	patientSilence: boolean;
	autoGreet: boolean;
	handsFreeSilenceMs: number;
	defaultTalkMode: 'ptt' | 'handsfree' | null;
	/**
	 * Opt-in conversation memory review. When true: requests user-side speech
	 * transcription from the realtime provider, keeps a bounded client-side transcript
	 * of both sides of a hands-free conversation, and posts it to this binding's own
	 * Hermes backend for a dedicated memory-extraction pass when the conversation is
	 * explicitly ended. Default false — fully inert, zero behavioral change, when unset.
	 */
	reviewConversationForMemory: boolean;
	/**
	 * Per-binding realtime voice override. `null` = "use the provider default"
	 * (`caps.defaultVoice` / env override) — every existing binding keeps today's exact
	 * behavior when this is unset. Resolved with precedence in
	 * `src/lib/providers/active.server.ts`'s `resolveSessionConfig()`.
	 */
	voiceId: string | null;
	/**
	 * Whether this binding has a Hermes Agent backend (file-only; never settable via
	 * `/owner/users` or any other HTTP mutator — a deployer sets it by hand-editing
	 * `data/bindings.json`). Default true. When false the binding is voice-only: no realtime
	 * tools, no delegation/tasks/glance/greeting prefetch, the model greets itself, and the
	 * Hermes base/key fields of the row are optional.
	 */
	hermesEnabled: boolean;
	/**
	 * Free-text notes from the deployer, appended to this binding's realtime instructions
	 * (file-only, never HTTP-settable). NOT a secret: it ships to the browser with the rest of
	 * the persona, so never put credentials in it. Default '' (inert, prompt byte-identical).
	 */
	customInstructions: string;
	/**
	 * xAI only, hands-free only: ask the provider to start a response after this many ms of
	 * user silence (a gentle check-in). `null` = off (today's behavior). File-only.
	 */
	idleCheckInMs: number | null;
	/** xAI only: output speech speed multiplier (0.7-1.5). `null` = provider default. File-only. */
	speechSpeed: number | null;
	/**
	 * Pin the language the assistant speaks (and hint for transcription), instead of following
	 * the interface language. `null` = follow the interface language. File-only.
	 */
	spokenLocale: Locale | null;
};

export const DEFAULT_ASSISTANT_NAME = 'Hermes';

export const DEFAULT_PERSONA: VoicePersona = {
	assistantName: DEFAULT_ASSISTANT_NAME,
	addressName: '',
	formalAddress: false,
	patientSilence: false,
	autoGreet: false,
	handsFreeSilenceMs: 1200,
	defaultTalkMode: null,
	reviewConversationForMemory: false,
	voiceId: null,
	hermesEnabled: true,
	customInstructions: '',
	idleCheckInMs: null,
	speechSpeed: null,
	spokenLocale: null
};

export const MIN_IDLE_CHECKIN_MS = 15_000;
export const MAX_IDLE_CHECKIN_MS = 120_000;
export const MIN_SPEECH_SPEED = 0.7;
export const MAX_SPEECH_SPEED = 1.5;
export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 2000;

export const MIN_HANDS_FREE_SILENCE_MS = 400;
export const MAX_HANDS_FREE_SILENCE_MS = 15_000;
export const MAX_PERSONA_NAME_CHARS = 40;

// C0 + C1 control characters.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F-\x9F]/g;

function normalizeName(raw: unknown, fallback: string): string {
	if (typeof raw !== 'string') return fallback;
	const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
	if (!cleaned) return fallback;
	return cleaned.slice(0, MAX_PERSONA_NAME_CHARS);
}

function normalizeBool(raw: unknown, fallback: boolean): boolean {
	return typeof raw === 'boolean' ? raw : fallback;
}

function normalizeSilenceMs(raw: unknown, fallback: number): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
	const rounded = Math.round(raw);
	return Math.min(MAX_HANDS_FREE_SILENCE_MS, Math.max(MIN_HANDS_FREE_SILENCE_MS, rounded));
}

/** Control chars other than \n (C0 + C1 + DEL). */
// eslint-disable-next-line no-control-regex
const NON_NEWLINE_CONTROL_RE = /[\x00-\x09\x0B-\x1F\x7F-\x9F]/g;

/**
 * Free-text deployer notes: normalize line endings, drop control characters (tab becomes a
 * space), remove the `<<<`/`>>>` marker sequences the prompt builders use as delimiters,
 * collapse runs of blank lines, trim and cap. Non-strings become ''.
 */
export function normalizeCustomInstructions(raw: unknown): string {
	if (typeof raw !== 'string') return '';
	let s = raw.replace(/\r\n?/g, '\n').replace(/\t/g, ' ');
	s = s.replace(NON_NEWLINE_CONTROL_RE, '');
	// Loop: removing one marker can splice its neighbours into a new one (`<<<<<<` style).
	while (/<<<|>>>/.test(s)) s = s.replace(/<<<|>>>/g, '');
	s = s.replace(/\n{3,}/g, '\n\n');
	s = s.trim().slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS).trim();
	return s;
}

function normalizeIdleCheckInMs(raw: unknown, fallback: number | null): number | null {
	if (raw === null) return null;
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
	return Math.min(MAX_IDLE_CHECKIN_MS, Math.max(MIN_IDLE_CHECKIN_MS, Math.round(raw)));
}

function normalizeSpeechSpeed(raw: unknown, fallback: number | null): number | null {
	if (raw === null) return null;
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
	const clamped = Math.min(MAX_SPEECH_SPEED, Math.max(MIN_SPEECH_SPEED, raw));
	return Math.round(clamped * 100) / 100;
}

function normalizeTalkMode(raw: unknown): 'ptt' | 'handsfree' | null {
	return raw === 'ptt' || raw === 'handsfree' ? raw : null;
}

/**
 * Realtime voice id — e.g. an xAI TTS `voice_id` or an OpenAI Realtime voice name.
 * `null` = no override (use the provider default). Strict-by-construction: anything
 * that doesn't cleanly match is rejected outright (returns `null`), never silently
 * truncated/escaped, because this value can end up written into `.env`
 * (`XAI_VOICE`/`OPENAI_VOICE`, see envFile.server.ts) or a realtime `session.update`
 * payload — see the newline-injection note below.
 */
const VOICE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function normalizeVoiceId(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	// Embedded CR/LF is a real .env-injection vector once XAI_VOICE/OPENAI_VOICE join
	// MANAGED_ENV_KEYS (see envFile.server.ts's writeEnvFileAtomic newline rejection) —
	// reject outright here rather than silently stripping and letting a
	// looks-truncated-but-still-matches value slip through.
	if (/[\r\n]/.test(raw)) return null;
	const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim().toLowerCase();
	return VOICE_ID_RE.test(cleaned) ? cleaned : null;
}

/** Unknown/invalid input, or any invalid individual field, falls back to DEFAULT_PERSONA per field. */
export function normalizePersona(raw: unknown): VoicePersona {
	const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
	return {
		assistantName: normalizeName(o.assistantName, DEFAULT_PERSONA.assistantName),
		addressName: normalizeName(o.addressName, DEFAULT_PERSONA.addressName),
		formalAddress: normalizeBool(o.formalAddress, DEFAULT_PERSONA.formalAddress),
		patientSilence: normalizeBool(o.patientSilence, DEFAULT_PERSONA.patientSilence),
		autoGreet: normalizeBool(o.autoGreet, DEFAULT_PERSONA.autoGreet),
		handsFreeSilenceMs: normalizeSilenceMs(
			o.handsFreeSilenceMs,
			DEFAULT_PERSONA.handsFreeSilenceMs
		),
		defaultTalkMode: normalizeTalkMode(o.defaultTalkMode),
		reviewConversationForMemory: normalizeBool(
			o.reviewConversationForMemory,
			DEFAULT_PERSONA.reviewConversationForMemory
		),
		voiceId: normalizeVoiceId(o.voiceId),
		hermesEnabled: normalizeBool(o.hermesEnabled, DEFAULT_PERSONA.hermesEnabled),
		customInstructions: normalizeCustomInstructions(o.customInstructions),
		idleCheckInMs: normalizeIdleCheckInMs(o.idleCheckInMs, DEFAULT_PERSONA.idleCheckInMs),
		speechSpeed: normalizeSpeechSpeed(o.speechSpeed, DEFAULT_PERSONA.speechSpeed),
		spokenLocale: normalizePersonaLocale(o.spokenLocale, DEFAULT_PERSONA.spokenLocale)
	};
}

function normalizePersonaLocale(raw: unknown, fallback: Locale | null): Locale | null {
	if (raw === null) return null;
	return isLocale(raw) ? raw : fallback;
}

function normalizeTalkModePatch(
	raw: unknown,
	fallback: 'ptt' | 'handsfree' | null
): 'ptt' | 'handsfree' | null {
	if (raw === null) return null;
	return raw === 'ptt' || raw === 'handsfree' ? raw : fallback;
}

function normalizeVoiceIdPatch(raw: unknown, fallback: string | null): string | null {
	if (raw === null) return null;
	if (typeof raw !== 'string') return fallback;
	return normalizeVoiceId(raw) ?? fallback;
}

/**
 * Partial-update merge: only keys actually present (own-property, per
 * `Object.prototype.hasOwnProperty`) in `body` are considered; every absent key is
 * carried over unchanged from `current`. An invalid/garbage-typed *present* key also
 * falls back to `current`'s existing value — never to `DEFAULT_PERSONA`.
 *
 * This is the direct fix for a footgun in naively calling `normalizePersona()` on a
 * partial request body: that function fills every absent field from `DEFAULT_PERSONA`,
 * so a single-field edit (e.g. `{ autoGreet: true }`) would silently reset every other
 * persona field (assistant name, silence timeout, etc.) back to the default. Used by
 * the owner users PATCH route (`src/routes/api/owner/users/[id]/+server.ts`).
 */
export function mergePersonaPatch(current: VoicePersona, body: unknown): VoicePersona {
	const o = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
	const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

	return {
		assistantName: has('assistantName')
			? normalizeName(o.assistantName, current.assistantName)
			: current.assistantName,
		addressName: has('addressName')
			? normalizeName(o.addressName, current.addressName)
			: current.addressName,
		formalAddress: has('formalAddress')
			? normalizeBool(o.formalAddress, current.formalAddress)
			: current.formalAddress,
		patientSilence: has('patientSilence')
			? normalizeBool(o.patientSilence, current.patientSilence)
			: current.patientSilence,
		autoGreet: has('autoGreet') ? normalizeBool(o.autoGreet, current.autoGreet) : current.autoGreet,
		handsFreeSilenceMs: has('handsFreeSilenceMs')
			? normalizeSilenceMs(o.handsFreeSilenceMs, current.handsFreeSilenceMs)
			: current.handsFreeSilenceMs,
		defaultTalkMode: has('defaultTalkMode')
			? normalizeTalkModePatch(o.defaultTalkMode, current.defaultTalkMode)
			: current.defaultTalkMode,
		reviewConversationForMemory: has('reviewConversationForMemory')
			? normalizeBool(o.reviewConversationForMemory, current.reviewConversationForMemory)
			: current.reviewConversationForMemory,
		voiceId: has('voiceId') ? normalizeVoiceIdPatch(o.voiceId, current.voiceId) : current.voiceId,
		hermesEnabled: has('hermesEnabled')
			? normalizeBool(o.hermesEnabled, current.hermesEnabled)
			: current.hermesEnabled,
		// File-only voice options: never taken from a patch body, always carried over.
		customInstructions: current.customInstructions,
		idleCheckInMs: current.idleCheckInMs,
		speechSpeed: current.speechSpeed,
		spokenLocale: current.spokenLocale
	};
}

/**
 * The persona keys an owner may set over HTTP (`/api/owner/users*`). Everything else on
 * VoicePersona (hermesEnabled, customInstructions, idleCheckInMs, speechSpeed, spokenLocale)
 * is file-only: a deployer edits `data/bindings.json` by hand.
 */
export const HTTP_SETTABLE_PERSONA_KEYS = [
	'assistantName',
	'addressName',
	'formalAddress',
	'patientSilence',
	'autoGreet',
	'handsFreeSilenceMs',
	'defaultTalkMode',
	'reviewConversationForMemory',
	'voiceId'
] as const;

/**
 * Only own-properties named in HTTP_SETTABLE_PERSONA_KEYS survive; feed the result to
 * `mergePersonaPatch` (PATCH) or `normalizePersona` (POST) so file-only fields can never be
 * set over HTTP.
 */
export function pickHttpPersonaFields(body: unknown): Record<string, unknown> {
	if (!body || typeof body !== 'object') return {};
	const o = body as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of HTTP_SETTABLE_PERSONA_KEYS) {
		if (Object.prototype.hasOwnProperty.call(o, key)) out[key] = o[key];
	}
	return out;
}
