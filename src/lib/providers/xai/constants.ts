/** xAI realtime constants (client-safe). */

export { PCM_RATE } from '../pcm';

export const DEFAULT_MODEL = 'grok-voice-latest';
export const DEFAULT_VOICE = 'eve';

/** Opt-in user-side transcription model (see VoicePersona.reviewConversationForMemory). */
export const DEFAULT_INPUT_TRANSCRIPTION_MODEL = 'grok-transcribe';

export const CLIENT_SECRETS_URL = 'https://api.x.ai/v1/realtime/client_secrets';
/**
 * Ephemeral secret lifetime. The secret is only checked at the WebSocket handshake — a session
 * outlives it (probe 2026-12-15) — so it only bounds how late a connection may be opened; the
 * client uses it for 30 s at most (voice/connectionPolicy.ts). Short = less exposure.
 */
export const DEFAULT_TTL_SECONDS = 60;

/** xAI's TTS voice catalog — see xai/voices.server.ts for the fetch + cache. */
export const TTS_VOICES_URL = 'https://api.x.ai/v1/tts/voices';

export function realtimeUrl(model: string): string {
	return `wss://api.x.ai/v1/realtime?model=${encodeURIComponent(model)}`;
}

/** @deprecated Prefer realtimeUrl(model) — kept for one-release import compatibility. */
export const REALTIME_URL = realtimeUrl(DEFAULT_MODEL);
