/** Shared provider-adapter types (client-safe). */

import {
	MAX_HANDS_FREE_SILENCE_MS,
	MAX_IDLE_CHECKIN_MS,
	MIN_HANDS_FREE_SILENCE_MS,
	MIN_IDLE_CHECKIN_MS
} from '#lib/persona/types.ts';

export type ProviderId = 'xai' | 'openai';

export type ProviderTransport = 'websocket_subprotocol' | 'webrtc';

export type ProviderCapabilities = {
	id: ProviderId;
	pcmRate: number;
	serverVad: boolean;
	tools: boolean;
	defaultModel: string;
	defaultVoice: string;
	mintPath: 'ephemeral_client_secret';
	transport: ProviderTransport;
};

export type EphemeralClientSecret = {
	value: string;
	expires_at: number;
};

/** Non-secret session mint payload returned to the browser. */
export type SessionMintResponse = EphemeralClientSecret & {
	provider: ProviderId;
	model: string;
	voice: string;
};

export type VoiceInfo = {
	id: string;
	name: string;
	description?: string;
	/** BCP-47-ish language tag from the provider's catalog, when it supplies one (xAI). */
	language?: string;
	/** Provider-recommended pick — surfaced as a hint in the picker UI, not auto-selected. */
	recommended?: boolean;
};

/** Wire-level turn_detection for realtime session.update (xAI + OpenAI). */
export type WireTurnDetection =
	| null
	| {
			type: 'server_vad';
			/** Silence before end-of-turn (ms). Provider default is often ~500. */
			silence_duration_ms?: number;
			threshold?: number;
			prefix_padding_ms?: number;
			create_response?: boolean;
			interrupt_response?: boolean;
			/** xAI only: after this much silence with no user turn, the provider starts a response
			 * (and re-arms after every response until the user speaks). */
			idle_timeout_ms?: number;
	  }
	| {
			type: 'semantic_vad';
			eagerness?: 'low' | 'medium' | 'high' | 'auto';
			create_response?: boolean;
			interrupt_response?: boolean;
	  };

/** xAI hands-free — silence-based VAD with a longer pause so mid-thought gaps don't steal the turn. */
export const XAI_HANDS_FREE_TURN_DETECTION = {
	type: 'server_vad',
	silence_duration_ms: 1200
} as const satisfies Exclude<WireTurnDetection, null>;

/** OpenAI hands-free — server_vad with a raised threshold (0.7, vs ~0.5 default) to resist false-trigger barge-in from acoustic echo/handling noise while the assistant is speaking; matches xAI's silence_duration_ms tuning rationale. */
export const OPENAI_HANDS_FREE_TURN_DETECTION = {
	type: 'server_vad',
	threshold: 0.7,
	prefix_padding_ms: 300,
	silence_duration_ms: 1200,
	create_response: true,
	interrupt_response: true
} as const satisfies Exclude<WireTurnDetection, null>;

/** @deprecated Prefer `handsFreeTurnDetectionFor(provider)` — aliases xAI. */
export const HANDS_FREE_TURN_DETECTION = XAI_HANDS_FREE_TURN_DETECTION;

const DEFAULT_HANDS_FREE_SILENCE_MS = XAI_HANDS_FREE_TURN_DETECTION.silence_duration_ms;

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

/**
 * No override, or an override equal to the default (1200ms), returns the frozen exported
 * const BY IDENTITY (not a copy) — this keeps every existing caller (the default binding,
 * which never sets `handsFreeSilenceMs` away from its 1200ms default) provably untouched.
 *
 * The `silenceMs` override is xAI-only for now — not wired through to OpenAI's
 * `silence_duration_ms` (out of scope / not yet implemented, not a capability gap in
 * `server_vad` itself) — so any override is ignored there and the frozen
 * OPENAI_HANDS_FREE_TURN_DETECTION const is always returned by identity.
 *
 * `idleTimeoutMs` (xAI only, null/undefined = off) adds `idle_timeout_ms`, clamped to the
 * persona bounds. Without it the identity path above is unchanged.
 */
export function handsFreeTurnDetectionFor(
	provider: ProviderId,
	opts?: { silenceMs?: number; idleTimeoutMs?: number | null }
): Exclude<WireTurnDetection, null> {
	if (provider === 'openai') {
		return OPENAI_HANDS_FREE_TURN_DETECTION;
	}
	const silenceMs = opts?.silenceMs;
	const idleTimeoutMs = opts?.idleTimeoutMs;
	const hasIdle = typeof idleTimeoutMs === 'number' && Number.isFinite(idleTimeoutMs);
	if (!hasIdle && (silenceMs === undefined || silenceMs === DEFAULT_HANDS_FREE_SILENCE_MS)) {
		return XAI_HANDS_FREE_TURN_DETECTION;
	}
	return {
		...XAI_HANDS_FREE_TURN_DETECTION,
		...(silenceMs !== undefined && silenceMs !== DEFAULT_HANDS_FREE_SILENCE_MS
			? {
					silence_duration_ms: clamp(
						silenceMs,
						MIN_HANDS_FREE_SILENCE_MS,
						MAX_HANDS_FREE_SILENCE_MS
					)
				}
			: {}),
		...(hasIdle
			? {
					idle_timeout_ms: clamp(
						Math.round(idleTimeoutMs),
						MIN_IDLE_CHECKIN_MS,
						MAX_IDLE_CHECKIN_MS
					)
				}
			: {})
	};
}

export type RealtimeServerEvent = {
	type: string;
	delta?: string;
	name?: string;
	call_id?: string;
	arguments?: string;
	error?: { message?: string; type?: string; code?: string };
	[key: string]: unknown;
};

/** Outcome of `RealtimeClient.sendSystemContext`. */
export type SystemContextResult = 'ok' | 'error' | 'timeout';

/**
 * Rejection of `RealtimeClient.connect()` for a transport-level failure (socket error/close
 * before the session was ready). Carries what the browser saw so callers can classify it
 * without parsing text: `closeCode` (e.g. 1006 abnormal closure) and whether the
 * `session.update` had already been sent when the socket died.
 */
export class RealtimeConnectError extends Error {
	closeCode?: number;
	afterSessionUpdate: boolean;
	constructor(message: string, opts?: { closeCode?: number; afterSessionUpdate?: boolean }) {
		super(message);
		this.name = 'RealtimeConnectError';
		this.closeCode = opts?.closeCode;
		this.afterSessionUpdate = opts?.afterSessionUpdate ?? false;
	}
}

/**
 * Handler contract:
 * - `onError` / `onClose` mean a TRANSPORT failure of an already connected client (connect()
 *   has resolved): the socket / peer connection is dead or dying, so the caller reconnects.
 * - A server-sent `error` event is NOT a transport failure: it is delivered through `onEvent`
 *   only (the session stays open) and the caller decides whether it matters.
 * - Before connect() has settled, failures are reported ONLY through its rejection (an `Error`,
 *   or a `RealtimeConnectError` for socket close/error) — never through onError/onClose.
 */
export type RealtimeClientHandlers = {
	onEvent?: (event: RealtimeServerEvent) => void;
	onOpen?: () => void;
	onClose?: (ev: CloseEvent) => void;
	onError?: (message: string) => void;
	/** xAI: the provider refused a `sendSystemContext` item (also fires when the refusal arrives
	 * after the caller stopped waiting). Never accompanied by `onError`/`onEvent`. */
	onSystemRejected?: () => void;
	/** WebRTC remote audio (OpenAI). Ignored by WebSocket clients. */
	onRemoteStream?: (stream: MediaStream) => void;
};

/**
 * Requests user-side speech-to-text from the realtime provider (opt-in memory-review
 * feature — see VoicePersona.reviewConversationForMemory). `languageHint` is left unset
 * by default: the app mirrors the user's spoken language rather than pinning it from the UI
 * locale. It is set only for a binding that pins its spoken language (VoicePersona.spokenLocale).
 */
export type InputTranscription = {
	model: string;
	languageHint?: string;
};

export type RealtimeClientOptions = {
	model?: string;
	voice?: string;
	/** Omit/null → no transcription requested, byte-identical session payload to today. */
	inputTranscription?: InputTranscription | null;
	/** VOICE_ASYNC_TASKS kill-switch (Part F) — gates which tools this client registers on
	 * session.update. Omitted → treated as enabled (matches the server-side default-on). */
	asyncTasksEnabled?: boolean;
	/** false → binding has no Hermes backend: no tools registered.
	 *  Omitted → true (today's behavior). */
	hermesEnabled?: boolean;
	/** xAI only: output speech speed multiplier. Omit/null → provider default (no field sent). */
	outputSpeed?: number | null;
};

/** Optional mic stream for WebRTC connect (shared with Lounge capture). */
export type RealtimeConnectMedia = {
	localStream: MediaStream;
};

export type RealtimeClient = {
	readonly ready: boolean;
	readonly open: boolean;
	/** Mic via MediaStream tracks (WebRTC); PCM `appendAudio` unused. */
	readonly usesMediaTracks: boolean;
	/** Hands-free may barge-in while speaking (browser AEC path). */
	readonly supportsBargeIn: boolean;
	connect(
		token: string,
		instructions: string,
		turnDetection?: WireTurnDetection,
		media?: RealtimeConnectMedia
	): Promise<void>;
	updateInstructions(instructions: string): void;
	setTurnDetection(turnDetection: WireTurnDetection): void;
	send(obj: Record<string, unknown>): void;
	appendAudio(base64Pcm16: string): void;
	cancelResponse(): void;
	clearInputBuffer(): void;
	sendFunctionCallOutput(callId: string, output: string): void;
	/** Inject a typed user turn as if spoken. Caller triggers `respond()`. */
	sendUserText(text: string): void;
	/**
	 * Adds a system-role context item (cross-session notes) and resolves once the provider
	 * confirms it (`'ok'`), rejects it (`'error'` — the rejection is swallowed here: it never
	 * reaches `onError`/`onEvent`, so it cannot tear the session down), or `timeoutMs` passes
	 * without either (`'timeout'`). Optional: only the xAI client implements it.
	 */
	sendSystemContext?(text: string, timeoutMs?: number): Promise<SystemContextResult>;
	/** Optional per-response override (e.g. `{ instructions }`) — same wire shape as the
	 * greeting flow's raw `send({type:'response.create', response:{...}})`. Omitted →
	 * byte-identical `{type:'response.create'}` to before this parameter existed. */
	respond(response?: Record<string, unknown>): void;
	commitAndRespond(response?: Record<string, unknown>): void;
	close(): void;
};
