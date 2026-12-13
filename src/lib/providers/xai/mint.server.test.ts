import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mintRealtimeClientSecret, probeMint } from './mint.server';

const GLOBAL = 'xai-GLOBAL-0123456789abcdefghij';
const OWN = 'xai-REPLACE_ME_0123456789abcdef';

function okResponse() {
	return new Response(JSON.stringify({ value: 'ephemeral-token', expires_at: 123 }), {
		status: 200
	});
}

describe('xAI mint key selection', () => {
	const fetchMock = vi.fn();

	beforeEach(() => {
		fetchMock.mockReset();
		fetchMock.mockImplementation(async () => okResponse());
		vi.stubGlobal('fetch', fetchMock);
		process.env.XAI_API_KEY = GLOBAL;
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		delete process.env.XAI_API_KEY;
	});

	const bearer = (): string =>
		(fetchMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers.Authorization!;

	it('no override uses the global key', async () => {
		await mintRealtimeClientSecret();
		expect(bearer()).toBe(`Bearer ${GLOBAL}`);
	});

	it('an explicit override is used and the global key is never sent', async () => {
		await mintRealtimeClientSecret({ apiKey: OWN });
		expect(bearer()).toBe(`Bearer ${OWN}`);
		expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(GLOBAL);
	});

	it('an explicit EMPTY override does not fall back to the global key', async () => {
		expect(await probeMint('')).toEqual({ ok: false, code: 'missing_key' });
		expect(await probeMint('   ')).toEqual({ ok: false, code: 'missing_key' });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('probeMint with undefined still uses the global key (setup probe behaviour)', async () => {
		expect(await probeMint(undefined)).toEqual({ ok: true });
		expect(bearer()).toBe(`Bearer ${GLOBAL}`);
	});
});
