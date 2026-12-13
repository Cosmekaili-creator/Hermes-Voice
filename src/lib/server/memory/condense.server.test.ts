import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	condenseIdle,
	enqueueCondense,
	MAX_QUEUED_CHUNKS,
	XAI_RESPONSES_URL
} from './condense.server';
import { memoryDir, readMemory, usageDir } from './store.server';

const OWN_KEY = 'xai-own-key-0123456789abcdefghij';
const OWN_KEY_2 = 'xai-own2-key-0123456789abcdefghi';
const GLOBAL_KEY = 'xai-global-key-0123456789abcdefg';
const TODAY = '2026-03-10';

let dir: string;

const FILE_A =
	'#MEM v1\n@ID\n- Odile; lives Nantes\n@PEOPLE\n- Hélène: dtr; Nantes\n@HEALTH\n@INTERESTS\n@ROUTINE\n@LIFE\n@EVENTS\n@FOLLOWUP';

function reply(text: string, cost = 0.01) {
	return new Response(
		JSON.stringify({
			status: 'completed',
			output: [
				{ type: 'reasoning' },
				{ type: 'message', content: [{ type: 'output_text', text }] }
			],
			usage: {
				input_tokens: 2000,
				output_tokens: 300,
				output_tokens_details: { reasoning_tokens: 200 },
				cost_in_usd_ticks: cost * 1e10
			}
		}),
		{ status: 200 }
	);
}

function turns(text: string) {
	return [
		{ role: 'user' as const, text },
		{ role: 'assistant' as const, text: 'ok' }
	];
}

async function setup(rows: Array<Record<string, unknown>>) {
	dir = await mkdtemp(path.join(tmpdir(), 'hv-condense-'));
	const now = new Date().toISOString();
	const base = (id: string, extra: Record<string, unknown>) => ({
		id,
		label: id,
		role: id === 'owner' ? 'owner' : 'user',
		voiceKey: `${id}-voice-key-0123456789abcdefghij`,
		enabled: true,
		createdAt: now,
		updatedAt: now,
		hermesEnabled: false,
		reviewConversationForMemory: true,
		...extra
	});
	await writeFile(
		path.join(dir, 'bindings.json'),
		JSON.stringify({
			version: 1,
			users: [
				base('owner', {
					hermesEnabled: true,
					hermesApiBase: 'http://127.0.0.1:8642',
					hermesApiKey: 'k',
					reviewConversationForMemory: false
				}),
				...rows.map((r) => base(r.id as string, r))
			]
		}),
		'utf8'
	);
	process.env.MULTI_USER = '1';
	process.env.BINDINGS_FILE = path.join(dir, 'bindings.json');
	process.env.MEMORY_DIR = path.join(dir, 'memory');
}

let logs: string[];
beforeEach(() => {
	logs = [];
	for (const m of ['log', 'warn', 'error'] as const) {
		vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
			logs.push(a.map(String).join(' '));
		});
	}
});
afterEach(async () => {
	await condenseIdle();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	for (const k of [
		'MULTI_USER',
		'BINDINGS_FILE',
		'MEMORY_DIR',
		'XAI_API_KEY',
		'MEMORY_DAILY_USD_CAP',
		'VOICE_PROVIDER'
	]) {
		delete process.env[k];
	}
	await rm(dir, { recursive: true, force: true });
});

function fetchMock(impl: (url: string, init: RequestInit) => Promise<Response> | Response) {
	const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
		impl(String(url), init ?? {})
	);
	vi.stubGlobal('fetch', fn);
	return fn;
}

const usageRows = async (id: string) =>
	(await readFile(path.join(usageDir(), `${id}.jsonl`), 'utf8'))
		.trim()
		.split('\n')
		.map((l) => JSON.parse(l) as Record<string, unknown>);

describe('keys', () => {
	it('own key for an own binding, XAI_API_KEY for a global one, two bindings never share keys', async () => {
		await setup([
			{ id: 'ownb', xaiApiKey: OWN_KEY },
			{ id: 'ownc', xaiApiKey: OWN_KEY_2 },
			{ id: 'globb' }
		]);
		process.env.XAI_API_KEY = GLOBAL_KEY;
		const seen: Array<{ key: string; user: string }> = [];
		fetchMock((url, init) => {
			expect(url).toBe(XAI_RESPONSES_URL);
			const auth = (init.headers as Record<string, string>).authorization!;
			const body = JSON.parse(String(init.body)) as { input: Array<{ content: string }> };
			seen.push({ key: auth.replace('Bearer ', ''), user: body.input[1]!.content });
			return reply('NO_CHANGE');
		});
		enqueueCondense('ownb', turns('first person talking here'), TODAY, 'en');
		enqueueCondense('ownc', turns('second person talking here'), TODAY, 'en');
		enqueueCondense('globb', turns('third person talking here'), TODAY, 'en');
		await condenseIdle();
		expect(seen).toHaveLength(3);
		const byText = (needle: string) => seen.find((s) => s.user.includes(needle))!;
		expect(byText('first person').key).toBe(OWN_KEY);
		expect(byText('second person').key).toBe(OWN_KEY_2);
		expect(byText('third person').key).toBe(GLOBAL_KEY);
		// Never a transcript of one binding inside another binding's call.
		expect(byText('first person').user).not.toContain('second person');
		// The key never reaches a log line.
		expect(logs.join('\n')).not.toContain(OWN_KEY);
		expect(logs.join('\n')).not.toContain(GLOBAL_KEY);
	});

	it('an invalid own key and a global binding without XAI_API_KEY make no call', async () => {
		await setup([{ id: 'badk', xaiApiKey: 'short' }, { id: 'globb' }]);
		process.env.XAI_API_KEY = '';
		const fetchFn = fetchMock(() => reply('NO_CHANGE'));
		enqueueCondense('badk', turns('hello hello hello hello'), TODAY, 'en');
		enqueueCondense('globb', turns('hello hello hello hello'), TODAY, 'en');
		await condenseIdle();
		expect(fetchFn).not.toHaveBeenCalled();
		expect((await usageRows('badk'))[0]!.outcome).toBe('error:no_key');
	});

	it('the request carries no temperature and store:false, effort low by default', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		let body: Record<string, unknown> = {};
		fetchMock((_u, init) => {
			body = JSON.parse(String(init.body));
			return reply('NO_CHANGE');
		});
		enqueueCondense('ownb', turns('hello hello hello hello'), TODAY, 'en');
		await condenseIdle();
		expect(body.store).toBe(false);
		expect(body.reasoning).toEqual({ effort: 'low' });
		expect(body).not.toHaveProperty('temperature');
		expect(body.model).toBe('grok-4.7');
	});
});

describe('outcomes', () => {
	it('writes a valid memory, keeps .prev, logs figures only', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		fetchMock(() => reply(FILE_A, 0.0123));
		enqueueCondense('ownb', turns('My daughter Hélène lives in Nantes, I am Odile'), TODAY, 'en');
		await condenseIdle();
		expect(await readMemory('ownb')).toBe(FILE_A);
		expect((await stat(path.join(memoryDir(), 'ownb.md'))).mode & 0o777).toBe(0o600);
		const [row] = await usageRows('ownb');
		expect(row).toMatchObject({
			outcome: 'written',
			key: 'own',
			input_tokens: 2000,
			output_tokens: 300,
			reasoning_tokens: 200,
			cost_source: 'ticks'
		});
		expect(row!.cost_usd).toBeCloseTo(0.0123, 6);
		const logText = logs.join('\n');
		expect(logText).toContain('hv-memory binding=ownb outcome=written');
		expect(logText).not.toContain('Nantes');
	});

	it('a rejected candidate keeps the old file and is saved as .rejected', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		fetchMock(() => reply(FILE_A));
		enqueueCondense('ownb', turns('My daughter Hélène lives in Nantes, I am Odile'), TODAY, 'en');
		await condenseIdle();
		fetchMock(() => reply('Sure! Here is a summary of the conversation.'));
		enqueueCondense('ownb', turns('Something else was said here today'), TODAY, 'en');
		await condenseIdle();
		expect(await readMemory('ownb')).toBe(FILE_A);
		expect(await readFile(path.join(memoryDir(), 'ownb.md.rejected'), 'utf8')).toContain('Sure!');
		expect((await usageRows('ownb')).at(-1)!.outcome).toBe('rejected:format');
	});

	it('warns after three consecutive failed runs', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		fetchMock(() => reply('garbage'));
		for (let i = 0; i < 3; i++) {
			enqueueCondense('ownb', turns(`message number ${i} for the test`), TODAY, 'en');
			await condenseIdle();
		}
		expect(logs.filter((l) => l.includes('3 consecutive'))).toHaveLength(1);
	});

	it.each([
		[
			'HTTP 503',
			() => new Response('upstream down xai-secretsecretsecret1234', { status: 503 }),
			'error:http_503'
		],
		['HTTP 400', () => new Response('bad', { status: 400 }), 'error:http_400'],
		['a network error', () => Promise.reject(new TypeError('fetch failed')), 'error:network'],
		[
			'a timeout',
			() => Promise.reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })),
			'error:timeout'
		]
	])(
		'%s: one call, no retry, nothing written, body redacted in logs',
		async (_n, impl, outcome) => {
			await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
			const fetchFn = fetchMock(impl as () => Promise<Response>);
			enqueueCondense('ownb', turns('hello hello hello hello'), TODAY, 'en');
			await condenseIdle();
			expect(fetchFn).toHaveBeenCalledTimes(1);
			expect(await readMemory('ownb')).toBe('');
			expect((await usageRows('ownb'))[0]!.outcome).toBe(outcome);
			expect(logs.join('\n')).not.toContain('xai-secretsecretsecret1234');
		}
	);

	it('an incomplete response is an error, billed figures kept', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		fetchMock(
			() =>
				new Response(
					JSON.stringify({ status: 'incomplete', usage: { input_tokens: 5, output_tokens: 6000 } }),
					{
						status: 200
					}
				)
		);
		enqueueCondense('ownb', turns('hello hello hello hello'), TODAY, 'en');
		await condenseIdle();
		const [row] = await usageRows('ownb');
		expect(row).toMatchObject({ outcome: 'error:no_output', output_tokens: 6000 });
	});

	it('an unchanged reply still drops an expired follow-up from the stored file', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		const withOld = FILE_A.replace('@FOLLOWUP', '@FOLLOWUP\n- 2026-01-01 old thing -> ask');
		await (await import('./store.server')).writeMemoryAtomic('ownb', withOld);
		fetchMock(() => reply('NO_CHANGE'));
		enqueueCondense('ownb', turns('hello hello hello hello'), TODAY, 'en');
		await condenseIdle();
		expect(await readMemory('ownb')).toBe(FILE_A);
		expect((await usageRows('ownb')).at(-1)!.outcome).toBe('unchanged');
	});

	it('stops at the per-binding daily USD cap', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		process.env.MEMORY_DAILY_USD_CAP = '0.05';
		fetchMock(() => reply(FILE_A, 0.06));
		enqueueCondense('ownb', turns('first thing said here today'), TODAY, 'en');
		await condenseIdle();
		const fetchFn = fetchMock(() => reply(FILE_A, 0.06));
		enqueueCondense('ownb', turns('second thing said here today'), TODAY, 'en');
		await condenseIdle();
		expect(fetchFn).not.toHaveBeenCalled();
		expect((await usageRows('ownb')).at(-1)!.outcome).toBe('error:daily_cap');
	});

	it('provider flipped to openai after the chunk was queued: no call', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		process.env.VOICE_PROVIDER = 'openai';
		const fetchFn = fetchMock(() => reply('NO_CHANGE'));
		enqueueCondense('ownb', turns('hello hello hello hello'), TODAY, 'en');
		await condenseIdle();
		expect(fetchFn).not.toHaveBeenCalled();
	});
});

describe('queueing', () => {
	it('chunks that arrive during a call are coalesced into ONE next call, and the read-modify-write is serialized', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		let release!: (r: Response) => void;
		const users: string[] = [];
		const fetchFn = fetchMock((_u, init) => {
			const body = JSON.parse(String(init.body)) as { input: Array<{ content: string }> };
			users.push(body.input[1]!.content);
			if (users.length === 1) return new Promise<Response>((r) => (release = r));
			return reply('NO_CHANGE');
		});
		enqueueCondense('ownb', turns('chunk one words'), TODAY, 'en');
		await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
		enqueueCondense('ownb', turns('chunk two words'), TODAY, 'en');
		enqueueCondense('ownb', turns('chunk three words'), TODAY, 'en');
		release(reply(FILE_A));
		await condenseIdle();
		expect(fetchFn).toHaveBeenCalledTimes(2);
		// The second call sees the first call's output as its CURRENT FILE, and both queued chunks.
		expect(users[1]).toContain('Hélène: dtr; Nantes');
		expect(users[1]).toContain('chunk two words');
		expect(users[1]).toContain('chunk three words');
		expect(users[1]!.indexOf('chunk two')).toBeLessThan(users[1]!.indexOf('chunk three'));
	});

	it('answers busy beyond the queue limit', async () => {
		await setup([{ id: 'ownb', xaiApiKey: OWN_KEY }]);
		let release!: (r: Response) => void;
		fetchMock(() => new Promise<Response>((r) => (release = r)));
		enqueueCondense('ownb', turns('chunk zero words'), TODAY, 'en');
		await vi.waitFor(() => expect(release).toBeTypeOf('function'));
		for (let i = 0; i < MAX_QUEUED_CHUNKS; i++) {
			expect(enqueueCondense('ownb', turns(`chunk ${i} words`), TODAY, 'en')).toBe('queued');
		}
		expect(enqueueCondense('ownb', turns('one too many words'), TODAY, 'en')).toBe('busy');
		release(reply('NO_CHANGE'));
		fetchMock(() => reply('NO_CHANGE'));
		await condenseIdle();
	});
});
