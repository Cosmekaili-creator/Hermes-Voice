import type { RequestEvent } from '@sveltejs/kit';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as SESSION } from './+server';

/**
 * Per-binding xAI key: the session mint uses the binding's own key exclusively, never falls
 * back to the shared key, and fails closed on a malformed key or a provider mismatch.
 */
const ORIGIN = 'http://localhost:5173';
const GLOBAL_KEY = 'xai-GLOBAL-0123456789abcdefghij';
const OWN_KEY = 'xai-REPLACE_ME_0123456789abcdef';
const OWNER_VK = 'owner-voice-key-0123456789abcdef';
const OWN_VK = 'own-key-user-voice-0123456789abcd';
const BAD_VK = 'bad-key-user-voice-0123456789abcd';
const PLAIN_VK = 'plain-user-voice-0123456789abcdef';

function uniqueIp(): string {
	return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(
		Math.random() * 255
	)}`;
}

function makeEvent(key: string): RequestEvent {
	const request = new Request(`${ORIGIN}/api/session`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Origin: ORIGIN,
			'x-hermes-voice-key': key
		},
		body: JSON.stringify({})
	});
	return {
		request,
		url: new URL(`${ORIGIN}/api/session`),
		cookies: {
			get: () => undefined,
			getAll: () => [],
			set: () => {},
			delete: () => {},
			serialize: () => ''
		},
		getClientAddress: uniqueIp,
		locals: { locale: 'en', principal: null },
		params: {},
		route: { id: '/api/session' },
		isDataRequest: false,
		isSubRequest: false,
		isRemoteRequest: false,
		platform: undefined,
		setHeaders: () => {},
		fetch: globalThis.fetch
	} as unknown as RequestEvent;
}

describe('POST /api/session with a per-binding xAI key', () => {
	let dir: string;
	const fetchMock = vi.fn();

	beforeEach(async () => {
		fetchMock.mockReset();
		fetchMock.mockImplementation(
			async () =>
				new Response(JSON.stringify({ value: 'ephemeral', expires_at: 99 }), { status: 200 })
		);
		vi.stubGlobal('fetch', fetchMock);
		dir = await mkdtemp(path.join(tmpdir(), 'hv-session-'));
		const now = new Date().toISOString();
		const row = (
			id: string,
			role: string,
			voiceKey: string,
			extra: Record<string, unknown> = {}
		) => ({
			id,
			label: id,
			role,
			voiceKey,
			hermesApiBase: 'http://127.0.0.1:8642',
			hermesApiKey: 'k',
			hermesSessionKey: 's',
			enabled: true,
			createdAt: now,
			updatedAt: now,
			...extra
		});
		const bindingsFile = path.join(dir, 'bindings.json');
		await writeFile(
			bindingsFile,
			JSON.stringify({
				version: 1,
				users: [
					row('owner', 'owner', OWNER_VK),
					row('own', 'user', OWN_VK, { xaiApiKey: OWN_KEY }),
					row('bad', 'user', BAD_VK, { xaiApiKey: 'bad key with spaces' }),
					row('plain', 'user', PLAIN_VK)
				]
			}),
			'utf8'
		);
		process.env.MULTI_USER = '1';
		process.env.BINDINGS_FILE = bindingsFile;
		process.env.XAI_API_KEY = GLOBAL_KEY;
		process.env.OPENAI_API_KEY = 'sk-testtesttesttest';
		delete process.env.VOICE_PROVIDER;
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		for (const k of [
			'MULTI_USER',
			'BINDINGS_FILE',
			'XAI_API_KEY',
			'OPENAI_API_KEY',
			'VOICE_PROVIDER'
		]) {
			delete process.env[k];
		}
		await rm(dir, { recursive: true, force: true });
	});

	const bearer = (): string =>
		(fetchMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers.Authorization!;

	it('own key: mints with the binding key while a different global key is set; body never has a key', async () => {
		const res = await SESSION(makeEvent(OWN_VK));
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(bearer()).toBe(`Bearer ${OWN_KEY}`);
		const text = await res.text();
		expect(text).not.toContain(OWN_KEY);
		expect(text).not.toContain(GLOBAL_KEY);
		expect(JSON.parse(text)).toMatchObject({ value: 'ephemeral', provider: 'xai' });
	});

	it('no own key: uses the global key', async () => {
		const res = await SESSION(makeEvent(PLAIN_VK));
		expect(res.status).toBe(200);
		expect(bearer()).toBe(`Bearer ${GLOBAL_KEY}`);
	});

	it('upstream 401 on the own key: 502, exactly one fetch, no fallback to the global key', async () => {
		fetchMock.mockImplementation(async () => new Response('unauthorized', { status: 401 }));
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		await expect(SESSION(makeEvent(OWN_VK))).rejects.toMatchObject({ status: 502 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(bearer()).toBe(`Bearer ${OWN_KEY}`);
		expect(JSON.stringify(errSpy.mock.calls)).not.toContain(OWN_KEY);
		errSpy.mockRestore();
	});

	it('malformed own key: 500, no fetch, never the global key', async () => {
		await expect(SESSION(makeEvent(BAD_VK))).rejects.toMatchObject({ status: 500 });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('own xAI key under VOICE_PROVIDER=openai: 500, no fetch', async () => {
		process.env.VOICE_PROVIDER = 'openai';
		await expect(SESSION(makeEvent(OWN_VK))).rejects.toMatchObject({ status: 500 });
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
