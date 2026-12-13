import type { RequestEvent } from '@sveltejs/kit';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { condenseIdle } from '#lib/server/memory/condense.server.ts';
import { writeMemoryAtomic } from '#lib/server/memory/store.server.ts';
import { POST as FLUSH } from '../memory-review/+server';
import { GET } from './+server';

const ORIGIN = 'http://localhost:5173';
const KEY_A = 'amy-voice-key-0123456789abcdefghijk';
const KEY_B = 'ben-voice-key-0123456789abcdefghijk';
const KEY_OFF = 'off-voice-key-0123456789abcdefghijk';

const FILE = (follow: string) =>
	`#MEM v1\n@ID\n- Amy; lives Nantes\n@PEOPLE\n@HEALTH\n@INTERESTS\n@ROUTINE\n@LIFE\n@EVENTS\n@FOLLOWUP\n${follow}`;

function uniqueIp(): string {
	return `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;
}

function makeEvent(o: {
	method?: string;
	body?: string;
	contentType?: string;
	key?: string;
	search?: string;
}): RequestEvent {
	const headers = new Headers({ Origin: ORIGIN });
	if (o.contentType !== undefined) headers.set('Content-Type', o.contentType);
	if (o.key) headers.set('x-hermes-voice-key', o.key);
	const method = o.method ?? 'POST';
	const url = `${ORIGIN}/api/memory${o.search ?? ''}`;
	return {
		request: new Request(url, { method, headers, ...(method === 'GET' ? {} : { body: o.body }) }),
		url: new URL(url),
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
		route: { id: '/api/memory' },
		isDataRequest: false,
		isSubRequest: false,
		isRemoteRequest: false,
		platform: undefined,
		setHeaders: () => {},
		fetch: globalThis.fetch
	} as unknown as RequestEvent;
}

const flush = (key: string, transcript: unknown, extra: Record<string, unknown> = {}) =>
	FLUSH(
		makeEvent({
			body: JSON.stringify({ transcript, ...extra }),
			contentType: 'application/json',
			key
		})
	);

const talk = (text: string) => [
	{ role: 'user', text },
	{ role: 'assistant', text: 'I see.' }
];

let dir: string;
let grok: ReturnType<typeof vi.fn>;

beforeEach(async () => {
	dir = await mkdtemp(path.join(tmpdir(), 'hv-memroute-'));
	const now = new Date().toISOString();
	const base = (id: string, voiceKey: string, extra: Record<string, unknown>) => ({
		id,
		label: id,
		role: id === 'amy' ? 'owner' : 'user',
		voiceKey,
		enabled: true,
		createdAt: now,
		updatedAt: now,
		hermesEnabled: false,
		hermesApiBase: 'http://127.0.0.1:8642',
		hermesApiKey: 'k',
		...extra
	});
	await writeFile(
		path.join(dir, 'bindings.json'),
		JSON.stringify({
			version: 1,
			users: [
				base('amy', KEY_A, { reviewConversationForMemory: true }),
				base('ben', KEY_B, { reviewConversationForMemory: true }),
				base('off', KEY_OFF, {})
			]
		}),
		'utf8'
	);
	process.env.MULTI_USER = '1';
	process.env.BINDINGS_FILE = path.join(dir, 'bindings.json');
	process.env.MEMORY_DIR = path.join(dir, 'memory');
	process.env.XAI_API_KEY = 'xai-test-key-0123456789abcdef';
	grok = vi.fn(
		async () =>
			new Response(
				JSON.stringify({
					status: 'completed',
					output: [{ type: 'message', content: [{ type: 'output_text', text: 'NO_CHANGE' }] }],
					usage: { input_tokens: 1, output_tokens: 1 }
				}),
				{ status: 200 }
			)
	);
	vi.stubGlobal('fetch', grok);
});

afterEach(async () => {
	await condenseIdle();
	vi.unstubAllGlobals();
	for (const k of ['MULTI_USER', 'BINDINGS_FILE', 'MEMORY_DIR', 'XAI_API_KEY', 'VOICE_PROVIDER']) {
		delete process.env[k];
	}
	await rm(dir, { recursive: true, force: true });
});

describe('GET /api/memory', () => {
	it('requires the voice key', async () => {
		await expect(GET(makeEvent({ method: 'GET' }))).rejects.toMatchObject({ status: 401 });
	});

	it('404 memory_disabled when local memory is off for the binding (no flag; openai provider)', async () => {
		const off = await GET(makeEvent({ method: 'GET', key: KEY_OFF }));
		expect(off.status).toBe(404);
		expect(((await off.json()) as { code: string }).code).toBe('memory_disabled');
		process.env.VOICE_PROVIDER = 'openai';
		const openai = await GET(makeEvent({ method: 'GET', key: KEY_A }));
		expect(openai.status).toBe(404);
	});

	it("serves the binding's own memory, no-store, with expired follow-ups pruned on serve", async () => {
		const day = (offset: number) =>
			new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
		await writeMemoryAtomic(
			'amy',
			FILE(`- ${day(-30)} old thing -> ask\n- ${day(2)} dentist -> ask result`)
		);
		const res = await GET(makeEvent({ method: 'GET', key: KEY_A, search: `?d=${day(0)}` }));
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('private, no-store');
		const json = (await res.json()) as { ok: boolean; memory: string };
		expect(json.ok).toBe(true);
		expect(json.memory).toContain('dentist -> ask result');
		expect(json.memory).not.toContain('old thing');
		// Another binding never sees it.
		const other = (await (await GET(makeEvent({ method: 'GET', key: KEY_B }))).json()) as {
			memory: string;
		};
		expect(other.memory).toBe('');
	});
});

describe('POST /api/memory-review — local memory branch', () => {
	it('accepts a text/plain beacon-shaped body of ~28 KB', async () => {
		const big = 'a long sentence about the garden and the roses. '.repeat(30);
		const turns = Array.from({ length: 18 }, (_, i) => ({
			role: i % 2 ? 'assistant' : 'user',
			text: `${i} ${big}`.slice(0, 1500)
		}));
		const body = JSON.stringify({ session_id: 's', transcript: turns, local_date: '2026-03-10' });
		expect(body.length).toBeGreaterThan(20_000);
		expect(body.length).toBeLessThan(30_000);
		const res = await FLUSH(
			makeEvent({ body, contentType: 'text/plain;charset=UTF-8', key: KEY_A })
		);
		expect(res.status).toBe(202);
		await condenseIdle();
		expect(grok).toHaveBeenCalledTimes(1);
	});

	it('the client local date reaches the condenser (clamped near the server date)', async () => {
		const today = new Date().toISOString().slice(0, 10);
		await flush(KEY_A, talk('I live in Nantes with my cat'), { local_date: today });
		await condenseIdle();
		const sent = JSON.parse(
			String(
				(grok.mock.calls[0] as unknown[])[1]
					? ((grok.mock.calls[0] as unknown[])[1] as RequestInit).body
					: '{}'
			)
		) as {
			input: Array<{ content: string }>;
		};
		expect(sent.input[1]!.content).toContain(`TODAY: ${today}`);
	});

	it('an identical transcript is acknowledged once and not run twice', async () => {
		const t = talk('I keep two goats near Quimper');
		expect((await flush(KEY_A, t)).status).toBe(202);
		await condenseIdle();
		expect((await flush(KEY_A, t)).status).toBe(202);
		await condenseIdle();
		expect(grok).toHaveBeenCalledTimes(1);
	});

	it('rejects an unusable transcript with 400', async () => {
		const res = await flush(KEY_A, [{ role: 'assistant', text: 'only me talking' }]);
		expect(res.status).toBe(400);
	});

	it('keeps more of the assistant side than the Hermes review (600 chars per turn)', async () => {
		const long = 'corrección '.repeat(50).trim();
		await flush(KEY_A, [
			{ role: 'user', text: 'Estoy cansada y quiero practicar' },
			{ role: 'assistant', text: long }
		]);
		await condenseIdle();
		const sent = JSON.parse(String(((grok.mock.calls[0] as unknown[])[1] as RequestInit).body)) as {
			input: Array<{ content: string }>;
		};
		const aLine = sent.input[1]!.content.split('\n').find((l) => l.startsWith('A: '))!;
		expect(aLine.length).toBeGreaterThan(400);
		expect(aLine.length).toBeLessThanOrEqual(610);
	});

	it('the daily bucket is per binding: the cap answers a distinct 429 code; another binding is unaffected', async () => {
		let last: Response | null = null;
		for (let i = 0; i < 41; i++) {
			last = await flush(KEY_A, talk(`distinct statement number ${i} about gardening`));
			await condenseIdle();
		}
		expect(last!.status).toBe(429);
		expect(((await last!.json()) as { code: string }).code).toBe('memory_daily_cap');
		expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
		expect((await flush(KEY_B, talk('Ben says hello and talks about fishing'))).status).toBe(202);
	});

	it('a busy 503 does not spend the daily budget', async () => {
		let release!: (r: Response) => void;
		grok.mockImplementation(() => new Promise<Response>((r) => (release = r)));
		expect((await flush(KEY_B, talk('first statement about gardening here'))).status).toBe(202);
		await vi.waitFor(() => expect(release).toBeTypeOf('function'));
		for (let i = 0; i < 6; i++) {
			expect((await flush(KEY_B, talk(`queued statement ${i} about fishing`))).status).toBe(202);
		}
		// 7 charged so far (1 running + 6 queued); the busy ones must not add to it.
		for (let i = 0; i < 40; i++) {
			expect((await flush(KEY_B, talk(`overflow statement ${i} about boats`))).status).toBe(503);
		}
		release(
			new Response(
				JSON.stringify({
					status: 'completed',
					output: [{ type: 'message', content: [{ type: 'output_text', text: 'NO_CHANGE' }] }]
				}),
				{ status: 200 }
			)
		);
		grok.mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						status: 'completed',
						output: [{ type: 'message', content: [{ type: 'output_text', text: 'NO_CHANGE' }] }]
					}),
					{ status: 200 }
				)
		);
		await condenseIdle();
		// Had the 40 busy attempts been charged, the budget (40) would be gone.
		expect((await flush(KEY_B, talk('after the burst statement about tea'))).status).toBe(202);
	});
});
