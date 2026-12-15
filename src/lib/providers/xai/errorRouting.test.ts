import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimeConnectError } from '../types';
import { createRealtimeClient } from './client';

class FakeWebSocket {
	static OPEN = 1;
	static CONNECTING = 0;
	static instances: FakeWebSocket[] = [];
	readyState = 1;
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: ((ev: { code: number; reason: string }) => void) | null = null;
	constructor() {
		FakeWebSocket.instances.push(this);
	}
	send(data: string) {
		this.sent.push(data);
	}
	close() {
		this.readyState = 3;
	}
	emit(event: Record<string, unknown>) {
		this.onmessage?.({ data: JSON.stringify(event) });
	}
}

function setup() {
	FakeWebSocket.instances = [];
	vi.stubGlobal('WebSocket', FakeWebSocket);
	const handlers = { onEvent: vi.fn(), onError: vi.fn(), onClose: vi.fn(), onOpen: vi.fn() };
	const client = createRealtimeClient(handlers);
	const p = client.connect('tok', 'INSTR', null);
	// Attach a handler right away so an expected rejection is never "unhandled".
	const settled = p.then(
		() => null,
		(e: unknown) => e
	);
	const ws = FakeWebSocket.instances[0]!;
	return { client, handlers, ws, p, settled };
}

async function ready() {
	const s = setup();
	s.ws.onopen?.();
	s.ws.emit({ type: 'session.updated' });
	await s.p;
	s.handlers.onEvent.mockClear();
	return s;
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('xAI server error events after ready', () => {
	it.each([
		['No active response found', 'cancel_failed'],
		['Error committing input audio buffer: buffer too small', 'input_audio_buffer_commit_empty'],
		['something unexpected', undefined]
	])('"%s" reaches onEvent only, socket stays open and ready', async (message, code) => {
		const { client, ws, handlers } = await ready();
		ws.emit({ type: 'error', error: { message, code } });
		expect(handlers.onEvent).toHaveBeenCalledTimes(1);
		expect(handlers.onError).not.toHaveBeenCalled();
		expect(handlers.onClose).not.toHaveBeenCalled();
		expect(client.open).toBe(true);
		expect(client.ready).toBe(true);
	});

	it('a socket error after ready is a transport failure: onError(websocketError)', async () => {
		const { ws, handlers } = await ready();
		ws.onerror?.();
		expect(handlers.onError).toHaveBeenCalledWith('websocketError');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a socket close after ready reaches onClose', async () => {
		const { ws, handlers } = await ready();
		ws.onclose?.({ code: 1006, reason: '' });
		expect(handlers.onClose).toHaveBeenCalledTimes(1);
	});
});

describe('xAI failures before the session is ready', () => {
	it('a server error before session.updated rejects connect and reaches no handler', async () => {
		const { ws, handlers, settled } = setup();
		ws.onopen?.();
		ws.emit({ type: 'error', error: { message: 'bad session' } });
		const err = await settled;
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toBe('bad session');
		expect(handlers.onEvent).not.toHaveBeenCalled();
		expect(handlers.onError).not.toHaveBeenCalled();
		expect(handlers.onClose).not.toHaveBeenCalled();
	});

	it('a server error with no message maps to realtimeSessionError', async () => {
		const { ws, settled } = setup();
		ws.onopen?.();
		ws.emit({ type: 'error' });
		expect(((await settled) as Error).message).toBe('realtimeSessionError');
	});

	it('close after the session.update (1006) rejects with code and afterSessionUpdate, no onClose', async () => {
		const { ws, handlers, settled } = setup();
		ws.onopen?.();
		ws.onclose?.({ code: 1006, reason: '' });
		const err = await settled;
		expect(err).toBeInstanceOf(RealtimeConnectError);
		expect((err as RealtimeConnectError).closeCode).toBe(1006);
		expect((err as RealtimeConnectError).afterSessionUpdate).toBe(true);
		expect((err as RealtimeConnectError).message).toBe('websocketClosed');
		expect(handlers.onClose).not.toHaveBeenCalled();
		expect(handlers.onError).not.toHaveBeenCalled();
	});

	it('close before onopen: afterSessionUpdate false, reason kept as message', async () => {
		const { ws, handlers, settled } = setup();
		ws.onclose?.({ code: 4001, reason: 'unauthorized' });
		const err = (await settled) as RealtimeConnectError;
		expect(err).toBeInstanceOf(RealtimeConnectError);
		expect(err.closeCode).toBe(4001);
		expect(err.afterSessionUpdate).toBe(false);
		expect(err.message).toBe('unauthorized');
		expect(handlers.onClose).not.toHaveBeenCalled();
	});

	it('error then close before settle: one rejection carrying the code, no leftover timer', async () => {
		const { ws, handlers, settled } = setup();
		ws.onopen?.();
		ws.onerror?.();
		expect(handlers.onError).not.toHaveBeenCalled();
		ws.onclose?.({ code: 1006, reason: '' });
		const err = (await settled) as RealtimeConnectError;
		expect(err).toBeInstanceOf(RealtimeConnectError);
		expect(err.closeCode).toBe(1006);
		expect(handlers.onError).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('error with no following close fails after 1 s as websocketError (no code)', async () => {
		const { ws, handlers, settled } = setup();
		ws.onopen?.();
		ws.onerror?.();
		await vi.advanceTimersByTimeAsync(999);
		expect(handlers.onError).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		const err = (await settled) as Error;
		expect(err.message).toBe('websocketError');
		expect(err).not.toBeInstanceOf(RealtimeConnectError);
		expect(handlers.onError).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('a successful connect leaves no pending timer after an early socket error', async () => {
		const { ws, p } = setup();
		ws.onopen?.();
		ws.onerror?.();
		ws.emit({ type: 'session.updated' });
		await p;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('the 20 s connect timeout rejects once and clears the error timer', async () => {
		const { ws, settled } = setup();
		ws.onopen?.();
		ws.onerror?.();
		await vi.advanceTimersByTimeAsync(1000);
		expect(((await settled) as Error).message).toBe('websocketError');
		await vi.advanceTimersByTimeAsync(25000);
		expect(vi.getTimerCount()).toBe(0);
	});
});
