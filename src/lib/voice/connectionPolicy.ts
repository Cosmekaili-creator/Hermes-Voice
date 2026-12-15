/**
 * Realtime connection policy — pure decisions, no DOM, no timers (node-testable).
 *
 * Why this exists: the ephemeral provider secret is only checked at the WebSocket handshake
 * (probe 2026-12-15: a session survives its secret's expiry by minutes). So an open + ready
 * client must be reused no matter how old its token is; token age only matters for opening a
 * NEW connection, and then by LOCAL age (not the provider's `expires_at`, which depends on the
 * phone clock being right).
 */
import { CAPABILITY_MATRIX } from '#lib/providers/matrix.ts';
import type { ProviderId } from '#lib/providers/types.ts';

/** A minted secret may open a connection only this soon after it arrived (TTL is 60 s on xAI). */
export const TOKEN_USE_WITHIN_MS = 30_000;

export type MintedTokenAge = { receivedAt: number; consumed: boolean };

/** Usable = not yet used to open a connection and young enough (local clock only). */
export function isTokenUsable(t: MintedTokenAge | null | undefined, now: number): boolean {
	return !!t && !t.consumed && now - t.receivedAt < TOKEN_USE_WITHIN_MS;
}

export type RealtimeConnectPlan = 'reuse' | 'connect' | 'mint-then-connect';

/**
 * - open + ready client: reuse (regardless of token age — the session outlives its secret);
 * - otherwise a usable token: connect with it; else mint a fresh one first.
 */
export function planRealtimeConnect(input: {
	clientOpen: boolean;
	clientReady: boolean;
	tokenUsable: boolean;
}): RealtimeConnectPlan {
	if (input.clientOpen && input.clientReady) return 'reuse';
	return input.tokenUsable ? 'connect' : 'mint-then-connect';
}

/**
 * Should the periodic warm recheck call `warm()`? Never while suspended/hidden or mid-turn.
 * WebSocket providers: only when the socket is not healthy. WebRTC: never (a tap mints just in
 * time; a background mint would be wasted). Unknown provider (nothing minted yet): yes, once, so
 * the provider can be learned.
 */
export function shouldWarmRecheck(input: {
	suspended: boolean;
	hidden: boolean;
	busy: boolean;
	state: string;
	hermesBridgeActive: boolean;
	provider: ProviderId | null;
	clientOpen: boolean;
	clientReady: boolean;
}): boolean {
	if (input.suspended || input.hidden) return false;
	if (input.busy || input.state !== 'idle' || input.hermesBridgeActive) return false;
	if (input.provider === null) return true;
	if (CAPABILITY_MATRIX[input.provider].transport === 'webrtc') return false;
	return !(input.clientOpen && input.clientReady);
}

/** A visible, open connection with no server event (xAI pings ~every 10 s) for this long is dead. */
export const LIVENESS_STALE_MS = 25_000;
/** After a short hide (inside the lifecycle grace) wait this long before the liveness check. */
export const VISIBLE_LIVENESS_CHECK_MS = 2_000;

/**
 * Has the connection gone quiet for too long? `lastServerEventAt` is the time of the latest server
 * event of any kind (or the successful connect). Unknown (never stamped) counts as stale.
 */
export function isConnectionStale(
	lastServerEventAt: number | null | undefined,
	now: number,
	staleMs: number = LIVENESS_STALE_MS
): boolean {
	if (!lastServerEventAt) return true;
	return now - lastServerEventAt > staleMs;
}
