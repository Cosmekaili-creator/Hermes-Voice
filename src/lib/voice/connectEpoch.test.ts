import { describe, expect, it, vi } from 'vitest';
import { createConnectEpoch, isSupersededError, SupersededError } from './connectEpoch';

const fakeClient = () => ({ close: vi.fn() });

describe('connect epoch', () => {
	it('a current epoch adopts the value untouched', () => {
		const e = createConnectEpoch();
		const n = e.begin();
		const c = fakeClient();
		expect(e.isCurrent(n)).toBe(true);
		expect(e.adopt(n, c)).toBe(c);
		expect(c.close).not.toHaveBeenCalled();
	});

	it('begin, invalidate, resolve: the late client is closed and SupersededError thrown', async () => {
		const e = createConnectEpoch();
		const n = e.begin();
		const c = fakeClient();
		const late = new Promise<typeof c>((resolve) => setTimeout(() => resolve(c), 0));
		e.invalidate(); // e.g. the reconnect attempt timed out and was abandoned
		const v = await late;
		expect(e.isCurrent(n)).toBe(false);
		expect(() => e.adopt(n, v)).toThrow(SupersededError);
		expect(c.close).toHaveBeenCalledTimes(1);
	});

	it('hidden during a warm connect: the transport close invalidates it, the late client is closed, not installed', async () => {
		const e = createConnectEpoch();
		const n = e.begin(); // warm() -> ensureRealtime() starts connecting
		const c = fakeClient();
		const connect = new Promise<typeof c>((resolve) => setTimeout(() => resolve(c), 10));
		e.invalidate(); // lifecycle closeTransport() while the handshake is in flight
		await expect(connect.then((rt) => e.adopt(n, rt))).rejects.toBeInstanceOf(SupersededError);
		expect(c.close).toHaveBeenCalledTimes(1);
	});

	it('a newer begin supersedes an older connect, which closes its client', () => {
		const e = createConnectEpoch();
		const first = e.begin();
		const second = e.begin();
		const a = fakeClient();
		const b = fakeClient();
		expect(() => e.adopt(first, a)).toThrow(SupersededError);
		expect(a.close).toHaveBeenCalledTimes(1);
		expect(e.adopt(second, b)).toBe(b);
		expect(b.close).not.toHaveBeenCalled();
	});

	it('a throwing close() still yields SupersededError', () => {
		const e = createConnectEpoch();
		const n = e.begin();
		e.invalidate();
		const bad = {
			close: vi.fn(() => {
				throw new Error('boom');
			})
		};
		expect(() => e.adopt(n, bad)).toThrow(SupersededError);
	});

	it('isSupersededError recognises only SupersededError', () => {
		expect(isSupersededError(new SupersededError())).toBe(true);
		expect(isSupersededError(new Error('superseded'))).toBe(false);
		expect(isSupersededError(undefined)).toBe(false);
	});
});
