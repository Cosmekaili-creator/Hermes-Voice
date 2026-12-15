/** /api/session failure classification — pure so it can be unit tested (node project). */
import type { VoiceErrorCode } from '../i18n/types';
import { RealtimeConnectError, type ProviderId } from '../providers/types';

/** Map a non-2xx /api/session status onto a specific i18n error key. */
export function sessionErrorForStatus(status: number): VoiceErrorCode {
	if (status === 401) return 'error.sessionUnauthorized';
	if (status === 403) return 'error.sessionForbidden';
	if (status === 429) return 'error.sessionRateLimited';
	if (status >= 500) return 'error.sessionUnavailable';
	return 'error.sessionRequestFailed';
}

/** True only when the browser positively reports offline. Never gates behaviour. */
export function isOffline(): boolean {
	return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** fetch() threw (DNS/TCP/CORS/offline) — no HTTP response at all. */
export function transportErrorCode(): VoiceErrorCode {
	return isOffline() ? 'error.offline' : 'error.networkFailed';
}

/** Provider replies this when we send response.cancel with nothing in flight. */
export function isBenignCancelError(message: string): boolean {
	const m = message.toLowerCase();
	return m.includes('no active response') || m.includes('cancellation failed');
}

/**
 * F2: parallel tool calls (start_task/clear_task_queue can fire several in one turn) each
 * funnel through completeToolCall(), which only calls respond() once — but a race is still
 * possible if two separate call paths each think they're the last outstanding call. When
 * that happens the provider replies with some phrasing of "already has an active response"
 * rather than the isBenignCancelError() message above — this is the second benign case, and
 * must not tear down the session (console.warn + return; the existing think-timer remains
 * the real backstop if a turn genuinely stalls).
 */
export function isBenignResponseCollision(message: string, code?: string): boolean {
	const m = message.toLowerCase();
	return (
		m.includes('already has an active response') ||
		code === 'conversation_already_has_active_response'
	);
}

/**
 * Provider replies this when we commit an input audio buffer that holds (almost) no audio —
 * e.g. a push-to-talk tap released before any speech reached the socket. Harmless: nothing to
 * transcribe, the session is fine. Matches the OpenAI-style code and the common phrasings.
 */
export function isBenignEmptyCommit(message: string, code?: string): boolean {
	if (code === 'input_audio_buffer_commit_empty') return true;
	const m = message.toLowerCase();
	return (
		m.includes('buffer too small') ||
		m.includes('commit_empty') ||
		(m.includes('commit') && (m.includes('empty') || m.includes('no audio')))
	);
}

/** Server `error` events that are not benign: ≥ this many within the window means the
 * session is probably wedged, so the caller escalates to an automatic reconnect. */
export const ERROR_STORM_THRESHOLD = 3;
export const ERROR_STORM_WINDOW_MS = 60_000;

/**
 * Error-storm guard. A server `error` event no longer tears the session down by itself (it is
 * delivered through onEvent only), so a fatal condition that emits repeated errors without
 * closing the socket would leave a session that looks open but is useless. `note()` records one
 * non-benign error and returns true when it is the `threshold`-th within `windowMs` (the history
 * then resets, so the next storm needs a fresh run of errors).
 */
export function createErrorStormGuard(
	opts: { threshold?: number; windowMs?: number; now?: () => number } = {}
) {
	const threshold = opts.threshold ?? ERROR_STORM_THRESHOLD;
	const windowMs = opts.windowMs ?? ERROR_STORM_WINDOW_MS;
	const now = opts.now ?? Date.now;
	let stamps: number[] = [];
	return {
		note(): boolean {
			const t = now();
			stamps = stamps.filter((s) => t - s < windowMs);
			stamps.push(t);
			if (stamps.length >= threshold) {
				stamps = [];
				return true;
			}
			return false;
		},
		reset() {
			stamps = [];
		}
	};
}

/**
 * Connect-failure messages (`Error.message` of a rejected `RealtimeClient.connect()`, including
 * `RealtimeConnectError`) that already have a translated status line.
 */
export const CONNECT_ERROR_CODES = {
	sessionConnectTimeout: 'error.sessionConnectTimeout',
	websocketError: 'error.websocketError',
	websocketClosed: 'error.websocketClosed',
	websocketFailed: 'error.websocketFailed',
	webrtcFailed: 'error.webrtcFailed',
	webrtcClosed: 'error.webrtcClosed',
	sdpExchangeFailed: 'error.sdpExchangeFailed',
	realtimeSessionError: 'error.realtimeSessionError'
} as const satisfies Record<string, VoiceErrorCode>;

/**
 * Provider connect-time error text plausibly referencing the realtime `voice` field
 * (e.g. an invalid/unsupported per-binding voiceId rejected server-side by the
 * provider). Deliberately loose — this only gates a one-shot, harmless-if-wrong
 * fallback retry (see ensureRealtime's voice-fallback branch), never a hard failure decision.
 * For a socket close it runs on the close `reason` (the message of `RealtimeConnectError`).
 */
export function looksLikeVoiceFieldError(err: unknown): boolean {
	const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
	return /\bvoice\b/i.test(message);
}

/**
 * A connect that died with an abnormal close (1006) after the `session.update` went out and before
 * `session.updated` came back: on xAI the signature of the provider refusing the session setup
 * (e.g. an over-long prompt, observed once on 2026-12-13, not reproducible in probes). Retrying
 * with the identical prompt would just loop, so the caller reports a specific error and does not
 * auto-retry (a manual Reconnect is still allowed). `connect()` rejecting means `session.updated`
 * was never received.
 */
/** The 2nd consecutive match finalizes (no more auto-retry); the 1st is a normal transport drop. */
export const INSTRUCTIONS_REJECTION_FINALIZE_AT = 2;

/**
 * Streak bookkeeping for isLikelyInstructionsRejection: an ordinary network drop right after the
 * session.update looks identical (1006), so one match alone is not enough. A non-match, an offline
 * browser (`online === false`) or a successful connect (caller resets to 0) breaks the streak.
 */
export function nextInstructionsRejectionStreak(
	err: unknown,
	provider: ProviderId,
	streak: number,
	online: boolean = !isOffline()
): { streak: number; finalize: boolean } {
	if (!online || !isLikelyInstructionsRejection(err, provider))
		return { streak: 0, finalize: false };
	const next = streak + 1;
	return { streak: next, finalize: next >= INSTRUCTIONS_REJECTION_FINALIZE_AT };
}

export function isLikelyInstructionsRejection(err: unknown, provider: ProviderId): boolean {
	return (
		provider === 'xai' &&
		err instanceof RealtimeConnectError &&
		err.closeCode === 1006 &&
		err.afterSessionUpdate
	);
}
