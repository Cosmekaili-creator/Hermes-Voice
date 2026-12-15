import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
	onclose: ((ev: unknown) => void) | null = null;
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

async function connected() {
	FakeWebSocket.instances = [];
	vi.stubGlobal('WebSocket', FakeWebSocket);
	const onEvent = vi.fn();
	const onError = vi.fn();
	const client = createRealtimeClient({ onEvent, onError });
	const p = client.connect('tok', 'INSTR', null);
	const ws = FakeWebSocket.instances[0]!;
	ws.onopen?.();
	ws.emit({ type: 'session.updated' });
	await p;
	onEvent.mockClear();
	return { client, ws, onEvent, onError };
}

const created = (ws: FakeWebSocket) =>
	ws.sent
		.map((s) => JSON.parse(s) as Record<string, unknown>)
		.filter((m) => m.type === 'conversation.item.create');

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('xAI sendSystemContext', () => {
	it('sends a system-role message item and resolves ok on conversation.item.added (role system)', async () => {
		const { client, ws, onError } = await connected();
		const p = client.sendSystemContext!('NOTES TEXT');
		expect(created(ws)).toEqual([
			{
				type: 'conversation.item.create',
				item: {
					type: 'message',
					role: 'system',
					content: [{ type: 'input_text', text: 'NOTES TEXT' }]
				}
			}
		]);
		ws.emit({ type: 'conversation.item.added', item: { role: 'system' } });
		await expect(p).resolves.toBe('ok');
		expect(onError).not.toHaveBeenCalled();
	});

	it('after confirmation, an identically worded error is a normal error again', async () => {
		const { client, ws, onEvent, onError } = await connected();
		const p = client.sendSystemContext!('NOTES');
		ws.emit({ type: 'conversation.item.added', item: { role: 'system' } });
		await expect(p).resolves.toBe('ok');
		onEvent.mockClear();
		ws.emit({
			type: 'error',
			error: { message: 'Invalid event received: conversation.item.create: other item' }
		});
		// A server error is now an event for the caller to judge, never a transport failure.
		expect(onEvent).toHaveBeenCalledTimes(1);
		expect(onError).not.toHaveBeenCalled();
	});

	it('a rejection (even a late one) notifies onSystemRejected; later sends answer error without sending', async () => {
		FakeWebSocket.instances = [];
		vi.stubGlobal('WebSocket', FakeWebSocket);
		const onSystemRejected = vi.fn();
		const onError = vi.fn();
		const client = createRealtimeClient({ onSystemRejected, onError });
		const c = client.connect('tok', 'INSTR', null);
		const ws = FakeWebSocket.instances[0]!;
		ws.onopen?.();
		ws.emit({ type: 'session.updated' });
		await c;
		const p = client.sendSystemContext!('NOTES', 100);
		await vi.advanceTimersByTimeAsync(100);
		await expect(p).resolves.toBe('timeout');
		// Late refusal, after the caller stopped waiting.
		ws.emit({
			type: 'error',
			error: { message: 'Invalid event received: conversation.item.create: x' }
		});
		expect(onSystemRejected).toHaveBeenCalledTimes(1);
		expect(onError).not.toHaveBeenCalled();
		const before = created(ws).length;
		await expect(client.sendSystemContext!('AGAIN')).resolves.toBe('error');
		expect(created(ws)).toHaveLength(before);
	});

	it('a rejected item resolves error and reaches NEITHER onEvent nor onError (no reconnect), socket stays open', async () => {
		const { client, ws, onEvent, onError } = await connected();
		const p = client.sendSystemContext!('NOTES');
		ws.emit({
			type: 'error',
			event_id: 'server-uuid',
			error: {
				type: 'invalid_request_error',
				code: 'invalid_event',
				message: 'Invalid event received: conversation.item.create: role system not allowed'
			}
		});
		await expect(p).resolves.toBe('error');
		expect(onEvent).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();
		expect(client.open).toBe(true);
	});

	it('an unrelated error still goes through, even while the item is pending', async () => {
		const { client, ws, onEvent, onError } = await connected();
		const p = client.sendSystemContext!('NOTES');
		ws.emit({ type: 'error', error: { message: 'rate limit exceeded' } });
		expect(onEvent).toHaveBeenCalledTimes(1);
		expect(onError).not.toHaveBeenCalled();
		ws.emit({ type: 'conversation.item.added', item: { role: 'system' } });
		await expect(p).resolves.toBe('ok');
	});

	it('times out without confirmation; a late rejection inside the 5 s window is still swallowed', async () => {
		const { client, ws, onEvent, onError } = await connected();
		const p = client.sendSystemContext!('NOTES', 1500);
		await vi.advanceTimersByTimeAsync(1500);
		await expect(p).resolves.toBe('timeout');
		vi.advanceTimersByTime(2000);
		ws.emit({
			type: 'error',
			error: { message: 'Invalid event received: conversation.item.create: x' }
		});
		expect(onError).not.toHaveBeenCalled();
		expect(onEvent).not.toHaveBeenCalled();
		// After the window an identically-worded error is a normal error again.
		vi.advanceTimersByTime(5000);
		ws.emit({
			type: 'error',
			error: { message: 'Invalid event received: conversation.item.create: x' }
		});
		expect(onEvent).toHaveBeenCalledTimes(1);
		expect(onError).not.toHaveBeenCalled();
	});

	it('does not touch conversation.item.added for a non-system item, and never swallows without a pending item', async () => {
		const { client, ws, onEvent, onError } = await connected();
		ws.emit({
			type: 'error',
			error: { message: 'Invalid event received: conversation.item.create: y' }
		});
		expect(onEvent).toHaveBeenCalledTimes(1);
		expect(onError).not.toHaveBeenCalled();
		onEvent.mockClear();
		const p = client.sendSystemContext!('NOTES', 100);
		ws.emit({ type: 'conversation.item.added', item: { role: 'user' } });
		expect(onEvent).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(100);
		await expect(p).resolves.toBe('timeout');
	});

	it('a closing socket settles the pending item; a not-ready client answers error without sending', async () => {
		const { client, ws } = await connected();
		const p = client.sendSystemContext!('NOTES');
		client.close();
		await expect(p).resolves.toBe('timeout');
		const fresh = createRealtimeClient({});
		await expect(fresh.sendSystemContext!('x')).resolves.toBe('error');
		expect(created(ws)).toHaveLength(1);
	});
});
