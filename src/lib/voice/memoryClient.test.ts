import { describe, expect, it, vi } from 'vitest';
import type { RealtimeClient, SystemContextResult } from '#lib/providers/types.ts';
import {
	buildFlushBody,
	createMemoryInjector,
	fetchMemory,
	HERMES_REVIEW_MAX_BODY_BYTES,
	localDateString,
	MEMORY_DAILY_CAP_CODE,
	MEMORY_FLUSH_MAX_BYTES,
	MEMORY_FLUSH_URL,
	postMemoryFlush,
	utf8Bytes
} from './memoryClient';

/** A fake realtime session that records everything in one ordered event log. */
function fakeRt(log: string[], result: SystemContextResult = 'ok', open = true) {
	return {
		get open() {
			return open;
		},
		sendSystemContext: vi.fn(async (text: string) => {
			log.push(`system-item:${text.slice(0, 12)}`);
			await Promise.resolve();
			log.push('system-item-settled');
			return result;
		})
	} as unknown as RealtimeClient & { sendSystemContext: ReturnType<typeof vi.fn> };
}

const memoryResponse = (memory: unknown, ok = true, status = 200) =>
	new Response(JSON.stringify({ ok, memory }), { status });

describe('createMemoryInjector — ordering', () => {
	it('the notes item is sent BEFORE the connect exposes the client, without waiting for the provider', async () => {
		const log: string[] = [];
		const injector = createMemoryInjector({
			build: (m) => `NOTES:${m}`,
			fetchFn: vi.fn(async () => memoryResponse('- fact')) as unknown as typeof fetch
		});
		const rt = fakeRt(log);
		// The provider never confirms: inject must still return (no latency added to the connect).
		rt.sendSystemContext.mockImplementation((text: string) => {
			log.push(`system-item:${text.slice(0, 12)}`);
			return new Promise(() => {});
		});
		// Mirrors ensureRealtime(): fetch starts first, inject is awaited, THEN the client is exposed.
		const pending = injector.start();
		expect(await injector.inject(rt, pending)).toBe('sent');
		log.push('client-exposed');
		log.push('response.create');
		expect(log).toEqual(['system-item:NOTES:- fact', 'client-exposed', 'response.create']);
		expect(rt.sendSystemContext).toHaveBeenCalledWith('NOTES:- fact', 5000);
	});

	it('first session: an empty file still sends the "no notes yet" item', async () => {
		const injector = createMemoryInjector({
			build: (m) => `[${m}]`,
			fetchFn: vi.fn(async () => memoryResponse('')) as unknown as typeof fetch
		});
		const rt = fakeRt([]);
		expect(await injector.inject(rt, injector.start())).toBe('sent');
		expect(rt.sendSystemContext).toHaveBeenCalledWith('[]', 5000);
	});

	it('a failed fetch with nothing cached sends nothing; a cached copy is reused on the next connect', async () => {
		const fetchFn = vi
			.fn()
			.mockResolvedValueOnce(memoryResponse('- cached'))
			.mockRejectedValueOnce(new TypeError('offline'));
		const injector = createMemoryInjector({
			build: (m) => m,
			fetchFn: fetchFn as unknown as typeof fetch
		});
		const first = fakeRt([]);
		await injector.inject(first, injector.start());
		const second = fakeRt([]);
		await injector.inject(second, injector.start());
		expect(second.sendSystemContext).toHaveBeenCalledWith('- cached', 5000);

		const fresh = createMemoryInjector({
			build: (m) => m,
			fetchFn: vi.fn().mockRejectedValue(new TypeError('offline')) as unknown as typeof fetch
		});
		const none = fakeRt([]);
		expect(await fresh.inject(none, fresh.start())).toBe('skipped');
		expect(none.sendSystemContext).not.toHaveBeenCalled();
	});

	it('does not wait forever for a slow fetch', async () => {
		const injector = createMemoryInjector({
			build: (m) => m,
			fetchWaitMs: 20,
			fetchFn: vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch
		});
		const rt = fakeRt([]);
		expect(await injector.inject(rt, injector.start())).toBe('skipped');
	});

	it('skips a dead session', async () => {
		const injector = createMemoryInjector({
			build: (m) => m,
			fetchFn: vi.fn(async () => memoryResponse('- x')) as unknown as typeof fetch
		});
		const closed = fakeRt([], 'ok', false);
		expect(await injector.inject(closed, injector.start())).toBe('skipped');
		const alive = fakeRt([]);
		expect(await injector.inject(alive, injector.start(), () => false)).toBe('skipped');
	});
});

describe('createMemoryInjector — breaker', () => {
	const mk = () =>
		createMemoryInjector({
			build: (m) => m,
			fetchFn: vi.fn(async () => memoryResponse('- x')) as unknown as typeof fetch
		});

	it('an async provider rejection (result error) stops every later attempt for the page lifetime', async () => {
		const injector = mk();
		expect(await injector.inject(fakeRt([], 'error'), injector.start())).toBe('sent');
		await Promise.resolve();
		await Promise.resolve();
		expect(injector.broken).toBe(true);
		const next = fakeRt([]);
		expect(await injector.inject(next, injector.start())).toBe('skipped');
		expect(next.sendSystemContext).not.toHaveBeenCalled();
	});

	it('trip() (the client reporting a late rejection) survives into the next connect', async () => {
		const injector = mk();
		await injector.inject(fakeRt([], 'timeout'), injector.start());
		expect(injector.broken).toBe(false);
		injector.trip();
		const next = fakeRt([]);
		expect(await injector.inject(next, injector.start())).toBe('skipped');
		expect(next.sendSystemContext).not.toHaveBeenCalled();
	});

	it('an unconfirmed (timed-out) item does not trip the breaker', async () => {
		const injector = mk();
		expect(await injector.inject(fakeRt([], 'timeout'), injector.start())).toBe('sent');
		await Promise.resolve();
		expect(injector.broken).toBe(false);
	});
});

describe('fetchMemory', () => {
	it('reads the notes, never rejects', async () => {
		expect(
			await fetchMemory(
				'2026-03-10',
				vi.fn(async () => memoryResponse('- a')) as unknown as typeof fetch
			)
		).toBe('- a');
		expect(
			await fetchMemory(
				'2026-03-10',
				vi.fn(async () => memoryResponse('', false, 404)) as unknown as typeof fetch
			)
		).toBeNull();
		expect(
			await fetchMemory(
				'2026-03-10',
				vi.fn(async () => memoryResponse(5)) as unknown as typeof fetch
			)
		).toBeNull();
		expect(
			await fetchMemory(
				'2026-03-10',
				vi.fn().mockRejectedValue(new Error('x')) as unknown as typeof fetch
			)
		).toBeNull();
	});
	it('passes the local date', async () => {
		const f = vi.fn<typeof fetch>(async () => memoryResponse(''));
		await fetchMemory('2026-03-10', f);
		expect(String(f.mock.calls[0]![0])).toBe('/api/memory?d=2026-03-10');
	});
});

describe('flush body', () => {
	it('local date is the calendar date in local time', () => {
		expect(localDateString(new Date(2026, 2, 9, 23, 59))).toBe('2026-03-09');
	});

	it('drops the oldest turns until the UTF-8 byte size fits (multi-byte text counts in bytes)', () => {
		const turn = (i: number) => ({ role: 'user' as const, text: `${i} ` + 'é'.repeat(1900) });
		const turns = Array.from({ length: 10 }, (_, i) => turn(i));
		const full = JSON.stringify({ session_id: 's', transcript: turns, local_date: '2026-03-10' });
		// More characters than bytes allowed would be misjudged by .length alone:
		expect(utf8Bytes(full)).toBeGreaterThan(full.length);
		const built = buildFlushBody('s', turns, '2026-03-10')!;
		expect(utf8Bytes(built.body)).toBeLessThanOrEqual(MEMORY_FLUSH_MAX_BYTES);
		expect(built.kept.length).toBeLessThan(10);
		expect(built.kept.at(-1)).toEqual(turns.at(-1));
		const parsed = JSON.parse(built.body) as {
			session_id: string;
			local_date: string;
			transcript: unknown[];
		};
		expect(parsed.local_date).toBe('2026-03-10');
		expect(parsed.transcript).toHaveLength(built.kept.length);
	});

	it('the Hermes-review body of a very long session stays under the server cap, newest turns kept', () => {
		// 400 turns of 2,000 two-byte characters is ~1.6 MB: far over the 256 KB server limit.
		const turns = Array.from({ length: 400 }, (_, i) => ({
			role: 'user' as const,
			text: `${i} ` + 'é'.repeat(1990)
		}));
		const built = buildFlushBody('s', turns, '2026-03-10', HERMES_REVIEW_MAX_BODY_BYTES)!;
		expect(HERMES_REVIEW_MAX_BODY_BYTES).toBeLessThan(256 * 1024);
		expect(utf8Bytes(built.body)).toBeLessThanOrEqual(HERMES_REVIEW_MAX_BODY_BYTES);
		expect(built.kept.length).toBeGreaterThan(20);
		expect(built.kept.length).toBeLessThan(400);
		expect(built.kept.at(-1)).toEqual(turns.at(-1));
	});

	it('a single turn too big for the cap yields null', () => {
		expect(
			buildFlushBody('s', [{ role: 'user', text: 'x'.repeat(100) }], '2026-03-10', 50)
		).toBeNull();
	});
});

describe('postMemoryFlush', () => {
	const ok = () => new Response('{}', { status: 202 });

	it('final: sendBeacon with a text/plain blob first; fetch only if the beacon refuses', async () => {
		const sendBeacon = vi.fn<(url: string, data: Blob) => boolean>(() => true);
		const fetchFn = vi.fn(async () => ok());
		expect(
			await postMemoryFlush('{"a":1}', true, {
				sendBeacon,
				fetch: fetchFn as unknown as typeof fetch
			})
		).toBe('sent');
		expect(sendBeacon).toHaveBeenCalledTimes(1);
		expect(sendBeacon.mock.calls[0]![0]).toBe(MEMORY_FLUSH_URL);
		const blob = sendBeacon.mock.calls[0]![1];
		expect(blob.type.toLowerCase()).toBe('text/plain;charset=utf-8');
		expect(await blob.text()).toBe('{"a":1}');
		expect(fetchFn).not.toHaveBeenCalled();

		const refuse = vi.fn(() => false);
		await postMemoryFlush('{"a":1}', true, {
			sendBeacon: refuse,
			fetch: fetchFn as unknown as typeof fetch
		});
		expect(fetchFn).toHaveBeenCalledTimes(1);
		const init = (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1];
		expect(init.keepalive).toBe(true);
		expect(init.credentials).toBe('same-origin');
	});

	it('non-final: a normal keepalive fetch, never the beacon', async () => {
		const sendBeacon = vi.fn(() => true);
		const fetchFn = vi.fn(async () => ok());
		expect(
			await postMemoryFlush('{}', false, { sendBeacon, fetch: fetchFn as unknown as typeof fetch })
		).toBe('sent');
		expect(sendBeacon).not.toHaveBeenCalled();
	});

	it.each([
		[429, 'retry'],
		[503, 'retry'],
		[400, 'failed'],
		[404, 'failed']
	])('HTTP %s -> %s', async (status, expected) => {
		const fetchFn = vi.fn(async () => new Response('{}', { status }));
		expect(await postMemoryFlush('{}', false, { fetch: fetchFn as unknown as typeof fetch })).toBe(
			expected
		);
	});

	it('a 429 for the daily cap is final (no requeue); a plain 429 is retryable', async () => {
		const capped = vi.fn(
			async () => new Response(JSON.stringify({ code: MEMORY_DAILY_CAP_CODE }), { status: 429 })
		);
		expect(await postMemoryFlush('{}', false, { fetch: capped as unknown as typeof fetch })).toBe(
			'failed'
		);
		const short = vi.fn(async () => new Response('Rate limited', { status: 429 }));
		expect(await postMemoryFlush('{}', false, { fetch: short as unknown as typeof fetch })).toBe(
			'retry'
		);
	});

	it('a network error is retryable', async () => {
		const fetchFn = vi.fn().mockRejectedValue(new TypeError('offline'));
		expect(await postMemoryFlush('{}', false, { fetch: fetchFn as unknown as typeof fetch })).toBe(
			'retry'
		);
	});
});
