import type { RequestEvent } from '@sveltejs/kit';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as LIST, POST as CREATE } from './+server';
import { PATCH } from './[id]/+server';

/**
 * File-only binding fields (xaiApiKey, customInstructions, idleCheckInMs, speechSpeed,
 * spokenLocale, hermesEnabled) can be set only by editing bindings.json: no owner HTTP route
 * may write them, and an unrelated owner edit must preserve them.
 */
const ORIGIN = 'http://localhost:5173';
const OWNER_KEY = 'owner-voice-key-0123456789abcdef';
const USER_KEY = 'user-voice-key-0123456789abcdefgh';
const NEW_KEY = 'brand-new-voice-key-0123456789abcd';
const OWN_XAI = 'xai-REPLACE_ME_0123456789abcdef';

function uniqueIp(): string {
	return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(
		Math.random() * 255
	)}`;
}

function makeEvent(opts: {
	method: string;
	body?: unknown;
	params?: Record<string, string>;
}): RequestEvent {
	const headers = new Headers({
		'Content-Type': 'application/json',
		Origin: ORIGIN,
		'x-hermes-voice-key': OWNER_KEY
	});
	const request = new Request(`${ORIGIN}/api/owner/users`, {
		method: opts.method,
		headers,
		...(opts.method === 'GET' ? {} : { body: JSON.stringify(opts.body ?? {}) })
	});
	return {
		request,
		url: new URL(`${ORIGIN}/api/owner/users`),
		cookies: {
			get: () => undefined,
			getAll: () => [],
			set: () => {},
			delete: () => {},
			serialize: () => ''
		},
		getClientAddress: uniqueIp,
		locals: { locale: 'en', principal: null },
		params: opts.params ?? {},
		route: { id: '/api/owner/users' },
		isDataRequest: false,
		isSubRequest: false,
		isRemoteRequest: false,
		platform: undefined,
		setHeaders: () => {},
		fetch: globalThis.fetch
	} as unknown as RequestEvent;
}

const FILE_ONLY_BODY = {
	xaiApiKey: 'xai-EVIL_0123456789abcdefghij',
	customInstructions: 'evil notes',
	idleCheckInMs: 20000,
	speechSpeed: 1.4,
	spokenLocale: 'es',
	hermesEnabled: false
};

describe('owner routes keep file-only fields file-only', () => {
	let dir: string;
	let bindingsFile: string;
	let envFile: string;

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'hv-file-only-'));
		bindingsFile = path.join(dir, 'bindings.json');
		envFile = path.join(dir, '.env');
		await writeFile(envFile, 'VOICE_URL_KEY=x\n', 'utf8');
		const now = new Date().toISOString();
		const row = (id: string, role: string, voiceKey: string, extra: Record<string, unknown>) => ({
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
		await writeFile(
			bindingsFile,
			JSON.stringify({
				version: 1,
				users: [
					row('owner', 'owner', OWNER_KEY, {}),
					row('u1', 'user', USER_KEY, {
						xaiApiKey: OWN_XAI,
						customInstructions: 'keep me',
						idleCheckInMs: 30000,
						speechSpeed: 1.1,
						spokenLocale: 'fr'
					})
				]
			}),
			'utf8'
		);
		process.env.MULTI_USER = '1';
		process.env.BINDINGS_FILE = bindingsFile;
		process.env.ENV_FILE = envFile;
	});

	afterEach(async () => {
		for (const k of ['MULTI_USER', 'BINDINGS_FILE', 'ENV_FILE']) delete process.env[k];
		await rm(dir, { recursive: true, force: true });
	});

	async function rowOf(id: string): Promise<Record<string, unknown>> {
		const file = JSON.parse(await readFile(bindingsFile, 'utf8')) as {
			users: Array<Record<string, unknown>>;
		};
		return file.users.find((u) => u.id === id)!;
	}

	it('PATCH {label} preserves the key and every file-only field', async () => {
		const res = await PATCH(
			makeEvent({ method: 'PATCH', params: { id: 'u1' }, body: { label: 'Renamed' } })
		);
		expect(res.status).toBe(200);
		const row = await rowOf('u1');
		expect(row).toMatchObject({
			label: 'Renamed',
			xaiApiKey: OWN_XAI,
			customInstructions: 'keep me',
			idleCheckInMs: 30000,
			speechSpeed: 1.1,
			spokenLocale: 'fr'
		});
	});

	it('PATCH with file-only keys in the body changes none of them', async () => {
		const res = await PATCH(
			makeEvent({ method: 'PATCH', params: { id: 'u1' }, body: { ...FILE_ONLY_BODY, label: 'x' } })
		);
		expect(res.status).toBe(200);
		const row = await rowOf('u1');
		expect(row).toMatchObject({
			xaiApiKey: OWN_XAI,
			customInstructions: 'keep me',
			idleCheckInMs: 30000,
			speechSpeed: 1.1,
			spokenLocale: 'fr',
			hermesEnabled: true
		});
	});

	it('PATCH still sets the HTTP-settable persona fields', async () => {
		await PATCH(
			makeEvent({
				method: 'PATCH',
				params: { id: 'u1' },
				body: { assistantName: 'Nova', autoGreet: true }
			})
		);
		expect(await rowOf('u1')).toMatchObject({ assistantName: 'Nova', autoGreet: true });
	});

	it('POST create ignores every file-only key', async () => {
		const res = await CREATE(
			makeEvent({
				method: 'POST',
				body: {
					label: 'New',
					voiceKey: NEW_KEY,
					hermesApiKey: 'hk',
					assistantName: 'Zed',
					...FILE_ONLY_BODY
				}
			})
		);
		expect(res.status).toBe(200);
		const created = ((await res.json()) as { user: { id: string } }).user;
		const row = await rowOf(created.id);
		expect(row.assistantName).toBe('Zed');
		expect(row).not.toHaveProperty('xaiApiKey');
		expect(row).toMatchObject({
			customInstructions: '',
			idleCheckInMs: null,
			speechSpeed: null,
			spokenLocale: null,
			hermesEnabled: true
		});
	});

	it('GET list never contains a raw key but reports set/hint', async () => {
		const res = await LIST(makeEvent({ method: 'GET' }));
		const text = await res.text();
		expect(text).not.toContain(OWN_XAI);
		const u1 = (JSON.parse(text) as { users: Array<Record<string, unknown>> }).users.find(
			(u) => u.id === 'u1'
		)!;
		expect(u1).toMatchObject({ xaiApiKeySet: true, xaiApiKeyValid: true });
		expect(u1).not.toHaveProperty('xaiApiKey');
	});
});
