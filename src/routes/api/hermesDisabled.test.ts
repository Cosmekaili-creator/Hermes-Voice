import type { RequestEvent } from '@sveltejs/kit';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Per-binding `hermesEnabled: false` (voice-only, no Hermes Agent backend): every route that
 * would talk to Hermes refuses cleanly BEFORE any Hermes work, and the owner-admin routes
 * keep working on a row that has no Hermes base/key. Hermes (and the task runner) are mocked at
 * the module boundary and asserted never called.
 */
const { callHermesChat, streamHermesChat, scheduleBinding, probeHermes } = vi.hoisted(() => ({
	callHermesChat: vi.fn(async () => ({ text: 'hello' })),
	streamHermesChat: vi.fn(async () => ({ text: 'ok' })),
	scheduleBinding: vi.fn(),
	probeHermes: vi.fn(async () => ({ ok: true as const }))
}));

vi.mock('#lib/server/hermes.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/hermes.ts')>()),
	callHermesChat,
	streamHermesChat
}));
vi.mock('#lib/server/tasks/runner.server.ts', () => ({ scheduleBinding, abortByTask: new Map() }));
vi.mock('#lib/server/setupProbes.server.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/setupProbes.server.ts')>()),
	probeHermes,
	probeXai: vi.fn(async () => ({ ok: true as const })),
	probeOpenAI: vi.fn(async () => ({ ok: true as const }))
}));

import { condenseIdle } from '#lib/server/memory/condense.server.ts';
import { POST as GREETING } from './greeting/+server';
import { POST as GLANCE } from './glance/+server';
import { POST as MEMORY_REVIEW } from './memory-review/+server';
import { POST as HERMES } from './hermes/+server';
import { POST as DISPATCH } from './tasks/dispatch/+server';
import { PATCH as OWNER_PATCH } from './owner/users/[id]/+server';
import { POST as OWNER_PROBE } from './owner/users/[id]/probe/+server';
import { GET as OWNER_HEALTH } from './owner/health/+server';

const ORIGIN = 'http://localhost:5173';
const OWNER_KEY = 'owner-voice-key-0123456789abcdef';
const OFF_KEY = 'offie-voice-key-0123456789abcdefg';
const NOFLAG_KEY = 'noflag-voice-key-0123456789abcdefg';
const ON_KEY = 'onnie-voice-key-0123456789abcdefgh';

function uniqueIp(): string {
	return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(
		Math.random() * 255
	)}`;
}

function makeEvent(opts: {
	method?: string;
	body?: unknown;
	key?: string;
	params?: Record<string, string>;
}): RequestEvent {
	const headers = new Headers({ 'Content-Type': 'application/json', Origin: ORIGIN });
	if (opts.key) headers.set('x-hermes-voice-key', opts.key);
	const method = opts.method ?? 'POST';
	const request = new Request(`${ORIGIN}/api/x`, {
		method,
		headers,
		...(method === 'GET' ? {} : { body: JSON.stringify(opts.body ?? {}) })
	});
	return {
		request,
		url: new URL(`${ORIGIN}/api/x`),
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
		route: { id: '/api/x' },
		isDataRequest: false,
		isSubRequest: false,
		isRemoteRequest: false,
		platform: undefined,
		setHeaders: () => {},
		fetch: globalThis.fetch
	} as unknown as RequestEvent;
}

async function codeOf(res: Response): Promise<string | undefined> {
	return ((await res.json()) as { code?: string }).code;
}

describe('hermesEnabled=false — routes refuse before any Hermes work', () => {
	let dir: string;
	let bindingsFile: string;
	let envFile: string;

	beforeEach(async () => {
		for (const m of [callHermesChat, streamHermesChat, scheduleBinding, probeHermes]) m.mockClear();
		dir = await mkdtemp(path.join(tmpdir(), 'hv-hermes-off-'));
		bindingsFile = path.join(dir, 'bindings.json');
		envFile = path.join(dir, '.env');
		await writeFile(envFile, 'VOICE_URL_KEY=x\n', 'utf8');
		const now = new Date().toISOString();
		const hermes = {
			hermesApiBase: 'http://127.0.0.1:8642',
			hermesApiKey: 'k',
			hermesSessionKey: 's'
		};
		const base = (id: string, role: string, voiceKey: string, extra: Record<string, unknown>) => ({
			id,
			label: id,
			role,
			voiceKey,
			enabled: true,
			createdAt: now,
			updatedAt: now,
			autoGreet: true,
			...extra
		});
		await writeFile(
			bindingsFile,
			JSON.stringify({
				version: 1,
				users: [
					// Owner stays on Hermes (the real owner row is the admin account).
					base('owner', 'owner', OWNER_KEY, { ...hermes }),
					// Voice-only default binding with no Hermes fields at all.
					base('offie', 'user', OFF_KEY, {
						hermesEnabled: false,
						reviewConversationForMemory: true
					}),
					// Voice-only, memory flag not set.
					base('noflag', 'user', NOFLAG_KEY, { hermesEnabled: false }),
					base('onnie', 'user', ON_KEY, { ...hermes })
				]
			}),
			'utf8'
		);
		process.env.MULTI_USER = '1';
		process.env.BINDINGS_FILE = bindingsFile;
		process.env.ENV_FILE = envFile;
		process.env.TASKS_DIR = dir;
		process.env.MEMORY_DIR = path.join(dir, 'memory');
		delete process.env.VOICE_APPROVALS_ENFORCE;
	});

	afterEach(async () => {
		await condenseIdle();
		vi.unstubAllGlobals();
		for (const k of [
			'MULTI_USER',
			'BINDINGS_FILE',
			'ENV_FILE',
			'TASKS_DIR',
			'MEMORY_DIR',
			'XAI_API_KEY',
			'VOICE_PROVIDER'
		]) {
			delete process.env[k];
		}
		await rm(dir, { recursive: true, force: true });
	});

	it('/api/greeting 404 hermes_disabled; the same row with Hermes on is not blocked', async () => {
		const res = await GREETING(makeEvent({ body: { k: OFF_KEY } }));
		expect(res.status).toBe(404);
		expect(await codeOf(res)).toBe('hermes_disabled');
		expect(callHermesChat).not.toHaveBeenCalled();

		const on = await GREETING(makeEvent({ body: { k: ON_KEY } }));
		expect(on.status).toBe(200);
		expect(callHermesChat).toHaveBeenCalledTimes(1);
	});

	it('/api/glance 404 hermes_disabled', async () => {
		const res = await GLANCE(makeEvent({ body: { k: OFF_KEY } }));
		expect(res.status).toBe(404);
		expect(await codeOf(res)).toBe('hermes_disabled');
		expect(callHermesChat).not.toHaveBeenCalled();
	});

	it('/api/memory-review (hermes off + flag): local memory — 202, a Grok call, no Hermes call', async () => {
		process.env.XAI_API_KEY = 'xai-test-key-0123456789abcdef';
		const grok = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({
						status: 'completed',
						output: [{ type: 'message', content: [{ type: 'output_text', text: 'NO_CHANGE' }] }],
						usage: { input_tokens: 10, output_tokens: 3 }
					}),
					{ status: 200 }
				)
		);
		vi.stubGlobal('fetch', grok);
		const res = await MEMORY_REVIEW(
			makeEvent({
				body: { k: OFF_KEY, transcript: [{ role: 'user', text: 'hello there my friend' }] }
			})
		);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ ok: true });
		await condenseIdle();
		expect(grok).toHaveBeenCalledTimes(1);
		expect(String(grok.mock.calls[0]![0])).toBe('https://api.x.ai/v1/responses');
		expect(streamHermesChat).not.toHaveBeenCalled();
		expect(callHermesChat).not.toHaveBeenCalled();
	});

	it('/api/memory-review (hermes off + flag) under VOICE_PROVIDER=openai: 404 memory_unavailable, no call', async () => {
		process.env.XAI_API_KEY = 'xai-test-key-0123456789abcdef';
		process.env.VOICE_PROVIDER = 'openai';
		const grok = vi.fn();
		vi.stubGlobal('fetch', grok);
		const res = await MEMORY_REVIEW(
			makeEvent({
				body: { k: OFF_KEY, transcript: [{ role: 'user', text: 'hello there my friend' }] }
			})
		);
		expect(res.status).toBe(404);
		expect(await codeOf(res)).toBe('memory_unavailable');
		expect(grok).not.toHaveBeenCalled();
		expect(streamHermesChat).not.toHaveBeenCalled();
	});

	it('/api/memory-review (hermes off + flag) without any xAI key: 404 memory_unavailable', async () => {
		delete process.env.XAI_API_KEY;
		const res = await MEMORY_REVIEW(
			makeEvent({
				body: { k: OFF_KEY, transcript: [{ role: 'user', text: 'hello there my friend' }] }
			})
		);
		expect(res.status).toBe(404);
		expect(await codeOf(res)).toBe('memory_unavailable');
	});

	it('/api/memory-review (hermes off, flag NOT set) stays 404 review_disabled', async () => {
		process.env.XAI_API_KEY = 'xai-test-key-0123456789abcdef';
		const res = await MEMORY_REVIEW(
			makeEvent({
				body: { k: NOFLAG_KEY, transcript: [{ role: 'user', text: 'hello there my friend' }] }
			})
		);
		expect(res.status).toBe(404);
		expect(await codeOf(res)).toBe('review_disabled');
		expect(streamHermesChat).not.toHaveBeenCalled();
	});

	it('/api/hermes 403 hermes_disabled', async () => {
		const res = await HERMES(makeEvent({ body: { k: OFF_KEY, request: 'What is the weather?' } }));
		expect(res.status).toBe(403);
		expect(await codeOf(res)).toBe('hermes_disabled');
		expect(streamHermesChat).not.toHaveBeenCalled();
	});

	it('/api/tasks/dispatch 403 hermes_disabled; nothing scheduled', async () => {
		const res = await DISPATCH(makeEvent({ body: { k: OFF_KEY, request: 'Send a mail to Bob' } }));
		expect(res.status).toBe(403);
		expect(await codeOf(res)).toBe('hermes_disabled');
		expect(scheduleBinding).not.toHaveBeenCalled();
	});

	it('/api/owner/users/[id]/probe 400 hermes_disabled; no probe', async () => {
		const res = await OWNER_PROBE(makeEvent({ key: OWNER_KEY, params: { id: 'offie' }, body: {} }));
		expect(res.status).toBe(400);
		expect(await codeOf(res)).toBe('hermes_disabled');
		expect(probeHermes).not.toHaveBeenCalled();
	});

	it('owner health: an off user is not probed, reads as disabled, and does not fail the overall status', async () => {
		process.env.XAI_API_KEY = 'xai-test';
		try {
			const res = await OWNER_HEALTH(makeEvent({ method: 'GET', key: OWNER_KEY }));
			const json = (await res.json()) as {
				ok: boolean;
				users: Array<{ id: string; hermes: { ok: boolean; disabled?: boolean } }>;
			};
			const off = json.users.find((u) => u.id === 'offie')!;
			expect(off.hermes).toEqual({ ok: true, disabled: true });
			expect(json.users.find((u) => u.id === 'onnie')!.hermes).toEqual({ ok: true });
			// Probed: owner + onnie only.
			expect(probeHermes).toHaveBeenCalledTimes(2);
			expect(json.ok).toBe(true);
		} finally {
			delete process.env.XAI_API_KEY;
		}
	});

	async function rowOf(id: string): Promise<Record<string, unknown>> {
		const file = JSON.parse(await readFile(bindingsFile, 'utf8')) as {
			users: Array<Record<string, unknown>>;
		};
		return file.users.find((u) => u.id === id)!;
	}

	it('owner PATCH on an off row with empty base/key: a label-only edit succeeds and keeps hermesEnabled:false', async () => {
		const res = await OWNER_PATCH(
			makeEvent({
				method: 'PATCH',
				key: OWNER_KEY,
				params: { id: 'offie' },
				body: { label: 'Renamed' }
			})
		);
		expect(res.status).toBe(200);
		const row = await rowOf('offie');
		expect(row.label).toBe('Renamed');
		expect(row.hermesEnabled).toBe(false);
		expect(row.hermesApiBase).toBe('');
		expect(row.hermesApiKey).toBe('');
	});

	it('owner PATCH on an off OWNER row: a label-only edit leaves the .env Hermes lines and process env untouched', async () => {
		const envText = [
			'VOICE_URL_KEY=x',
			'HERMES_API_BASE=http://127.0.0.1:8642',
			'HERMES_API_KEY=envkey',
			'HERMES_SESSION_KEY=agent:main:voice',
			''
		].join('\n');
		await writeFile(envFile, envText, 'utf8');
		const file = JSON.parse(await readFile(bindingsFile, 'utf8')) as {
			users: Array<Record<string, unknown>>;
		};
		const owner = file.users.find((u) => u.id === 'owner')!;
		owner.hermesEnabled = false;
		delete owner.hermesApiBase;
		delete owner.hermesApiKey;
		delete owner.hermesSessionKey;
		await writeFile(bindingsFile, JSON.stringify(file), 'utf8');
		const prev = {
			base: process.env.HERMES_API_BASE,
			key: process.env.HERMES_API_KEY,
			session: process.env.HERMES_SESSION_KEY
		};
		process.env.HERMES_API_BASE = 'http://127.0.0.1:8642';
		process.env.HERMES_API_KEY = 'envkey';
		process.env.HERMES_SESSION_KEY = 'agent:main:voice';
		try {
			const res = await OWNER_PATCH(
				makeEvent({
					method: 'PATCH',
					key: OWNER_KEY,
					params: { id: 'owner' },
					body: { label: 'Boss' }
				})
			);
			expect(res.status).toBe(200);
			expect((await rowOf('owner')).hermesEnabled).toBe(false);
			const after = await readFile(envFile, 'utf8');
			for (const line of envText.split('\n').filter((l) => l.startsWith('HERMES_'))) {
				expect(after).toContain(line);
			}
			expect(process.env.HERMES_API_BASE).toBe('http://127.0.0.1:8642');
			expect(process.env.HERMES_API_KEY).toBe('envkey');
			expect(process.env.HERMES_SESSION_KEY).toBe('agent:main:voice');
		} finally {
			for (const [k, v] of [
				['HERMES_API_BASE', prev.base],
				['HERMES_API_KEY', prev.key],
				['HERMES_SESSION_KEY', prev.session]
			] as const) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it('owner PATCH: the UI sending hermesApiBase "" is skipped (no validation error, row unchanged)', async () => {
		const res = await OWNER_PATCH(
			makeEvent({
				method: 'PATCH',
				key: OWNER_KEY,
				params: { id: 'offie' },
				body: { label: 'Still off', hermesApiBase: '', hermesApiKey: '' }
			})
		);
		expect(res.status).toBe(200);
		const row = await rowOf('offie');
		expect(row.hermesEnabled).toBe(false);
		expect(row.hermesApiBase).toBe('');
	});

	it('owner PATCH cannot flip the flag over HTTP (hand-edit only)', async () => {
		const res = await OWNER_PATCH(
			makeEvent({
				method: 'PATCH',
				key: OWNER_KEY,
				params: { id: 'offie' },
				body: { hermesEnabled: true, label: 'x' }
			})
		);
		expect(res.status).toBe(200);
		expect((await rowOf('offie')).hermesEnabled).toBe(false);
	});
});
