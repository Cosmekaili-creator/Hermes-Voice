/**
 * Pure helpers for the opt-in hands-free idle check-in (VoicePersona.idleCheckInMs).
 *
 * With `idle_timeout_ms` in the xAI turn detection, the PROVIDER starts a response after a
 * stretch of user silence. The app never asks for it, so the client has to recognise it:
 * every response the app starts itself sets `state = 'thinking'` BEFORE sending
 * `response.create`, therefore a `response.created` arriving while the state is `listening`
 * or `idle` is server-initiated. The provider also re-arms its timer after each response, so
 * an unanswered check-in repeats; the app caps that (see MAX_CONSECUTIVE_IDLE_CHECKINS).
 */

/** Mirrors VoiceDemoState (kept local so this module stays free of the svelte session file). */
type VoiceState = 'idle' | 'listening' | 'thinking' | 'speaking';

/** After this many accepted check-ins without the user speaking, the timer is switched off. */
export const MAX_CONSECUTIVE_IDLE_CHECKINS = 2;

/** How long a `timeout_triggered` stays "waiting for its response.created" (measured gap: ms). */
export const SERVER_IDLE_PENDING_MS = 5000;

export type ResponseCreatedInput = {
	state: VoiceState;
	/**
	 * `input_audio_buffer.timeout_triggered` was seen moments ago and no response.created has
	 * consumed it yet: the next response.created IS the provider's check-in, whatever the app
	 * is doing meanwhile (an app-started report/launch/typed turn may be in flight - that turn's
	 * own response.created is a different, later event, and its retry logic stays untouched).
	 */
	serverIdlePending: boolean;
	/** True only while the session's turn detection actually carries `idle_timeout_ms`. */
	idleLive: boolean;
	talkMode: 'ptt' | 'handsfree';
	armed: boolean;
	/** Cap reached: no further check-ins this stretch of silence. */
	suppressed: boolean;
	greetingTurnId: number | null;
	reportTurnId: number | null;
	hermesBridgeActive: boolean;
	userSpeechActive: boolean;
};

/**
 * Without the announcement (event missing/renamed) the state heuristic below still applies.
 *
 * - `app`: nothing special, handle `response.created` as always (always the answer when the
 *   feature is off, or the response is plausibly app-started).
 * - `accept`: a server-initiated check-in the app should adopt as its own turn.
 * - `cancel`: a server-initiated response the app does not want (e.g. past the cap, or the
 *   mic is no longer armed) - cancel it.
 */
export type ResponseCreatedVerdict = 'app' | 'accept' | 'cancel';

export function classifyResponseCreated(i: ResponseCreatedInput): ResponseCreatedVerdict {
	// The provider announced its own check-in: adopt it only when the app is idle-listening and
	// armed in hands-free; otherwise (an app turn in flight, PTT after a mode switch, speaking,
	// capped, user talking) cancel it. Cancelling never touches the app turn's bookkeeping.
	if (i.serverIdlePending) {
		const free =
			i.talkMode === 'handsfree' &&
			i.armed &&
			!i.suppressed &&
			i.state === 'listening' &&
			!i.userSpeechActive &&
			!i.hermesBridgeActive &&
			i.greetingTurnId === null &&
			i.reportTurnId === null;
		return free ? 'accept' : 'cancel';
	}
	// Feature not live on this connection: zero behavior change.
	if (!i.idleLive) return 'app';
	// Every app-started response is in `thinking` (or `speaking`) already.
	if (i.state !== 'listening' && i.state !== 'idle') return 'app';
	// An app-started turn awaiting its response (defensive: they set `thinking` first).
	if (i.greetingTurnId !== null || i.reportTurnId !== null || i.hermesBridgeActive) return 'app';
	// The user is mid-utterance: ambiguous, never cancel what may be an answer to them.
	if (i.userSpeechActive) return 'app';
	if (i.talkMode === 'handsfree' && i.armed && !i.suppressed && i.state === 'listening') {
		return 'accept';
	}
	return 'cancel';
}

/** True while a `timeout_triggered` announced at `pendingAt` is still waiting for its response. */
export function isServerIdlePending(pendingAt: number | null, now: number): boolean {
	return pendingAt !== null && now - pendingAt >= 0 && now - pendingAt < SERVER_IDLE_PENDING_MS;
}
