import { describe, expect, it } from 'vitest';
import {
	isConnectionStale,
	isTokenUsable,
	LIVENESS_STALE_MS,
	planRealtimeConnect,
	shouldWarmRecheck,
	TOKEN_USE_WITHIN_MS
} from './connectionPolicy';

const idle = {
	suspended: false,
	hidden: false,
	busy: false,
	state: 'idle',
	hermesBridgeActive: false,
	provider: 'xai' as const,
	clientOpen: false,
	clientReady: false
};

describe('isTokenUsable', () => {
	it('is usable when fresh and unconsumed', () => {
		expect(isTokenUsable({ receivedAt: 1000, consumed: false }, 1000 + 29_999)).toBe(true);
	});
	it('expires by LOCAL age at TOKEN_USE_WITHIN_MS', () => {
		expect(isTokenUsable({ receivedAt: 1000, consumed: false }, 1000 + TOKEN_USE_WITHIN_MS)).toBe(
			false
		);
	});
	it('a consumed token is never usable, and null is not usable', () => {
		expect(isTokenUsable({ receivedAt: 1000, consumed: true }, 1001)).toBe(false);
		expect(isTokenUsable(null, 1)).toBe(false);
	});
	it('ignores any provider expires_at: only receivedAt matters', () => {
		// A token whose provider-side expiry is long past (wrong phone clock) is still usable
		// by local age; the type does not even carry expires_at.
		expect(isTokenUsable({ receivedAt: 5000, consumed: false }, 6000)).toBe(true);
	});
});

describe('planRealtimeConnect', () => {
	it('reuses an open+ready client whatever the token state (stale or consumed)', () => {
		expect(planRealtimeConnect({ clientOpen: true, clientReady: true, tokenUsable: false })).toBe(
			'reuse'
		);
		expect(planRealtimeConnect({ clientOpen: true, clientReady: true, tokenUsable: true })).toBe(
			'reuse'
		);
	});
	it('closed client + usable token: connect', () => {
		expect(planRealtimeConnect({ clientOpen: false, clientReady: false, tokenUsable: true })).toBe(
			'connect'
		);
	});
	it('closed client + consumed/stale token: mint then connect', () => {
		expect(planRealtimeConnect({ clientOpen: false, clientReady: false, tokenUsable: false })).toBe(
			'mint-then-connect'
		);
	});
	it('open but not ready does not count as healthy', () => {
		expect(planRealtimeConnect({ clientOpen: true, clientReady: false, tokenUsable: true })).toBe(
			'connect'
		);
	});
});

describe('shouldWarmRecheck', () => {
	it('open+ready websocket client: false (never re-mints while the socket is healthy)', () => {
		expect(shouldWarmRecheck({ ...idle, clientOpen: true, clientReady: true })).toBe(false);
	});
	it('closed websocket client: true', () => {
		expect(shouldWarmRecheck(idle)).toBe(true);
	});
	it('suspended or hidden: false', () => {
		expect(shouldWarmRecheck({ ...idle, suspended: true })).toBe(false);
		expect(shouldWarmRecheck({ ...idle, hidden: true })).toBe(false);
	});
	it('busy, non-idle or bridge active: false', () => {
		expect(shouldWarmRecheck({ ...idle, busy: true })).toBe(false);
		expect(shouldWarmRecheck({ ...idle, state: 'listening' })).toBe(false);
		expect(shouldWarmRecheck({ ...idle, hermesBridgeActive: true })).toBe(false);
	});
	it('WebRTC provider: never (a tap mints just in time)', () => {
		expect(shouldWarmRecheck({ ...idle, provider: 'openai' })).toBe(false);
	});
	it('unknown provider: true so it can be learned', () => {
		expect(shouldWarmRecheck({ ...idle, provider: null })).toBe(true);
	});
});

describe('isConnectionStale', () => {
	it('fresh within the window, stale strictly past it', () => {
		expect(isConnectionStale(1000, 1000 + LIVENESS_STALE_MS)).toBe(false);
		expect(isConnectionStale(1000, 1000 + LIVENESS_STALE_MS + 1)).toBe(true);
	});
	it('a ping every ~10 s keeps it healthy', () => {
		expect(isConnectionStale(50_000, 60_000)).toBe(false);
	});
	it('never stamped counts as stale; the window is overridable', () => {
		expect(isConnectionStale(0, 5)).toBe(true);
		expect(isConnectionStale(null, 5)).toBe(true);
		expect(isConnectionStale(100, 200, 50)).toBe(true);
	});
});
