import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Binding } from '../bindings.server';
import {
	appendUsage,
	localMemoryEnabled,
	resolveMemoryXaiKey,
	memoryDir,
	readMemory,
	usageDir,
	usageToday,
	writeMemoryAtomic,
	writeRejected,
	type UsageLine
} from './store.server';

// copyFile makes libuv fchown() the destination, which `SystemCallFilter=~@privileged` kills with
// SIGSYS in production. The store must never call it.
const copyFileSpy = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	copyFileSpy.mockImplementation(() => {
		throw new Error('copyFile must not be used');
	});
	return { ...actual, copyFile: copyFileSpy };
});

let root: string;

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'hv-mem-store-'));
	process.env.MEMORY_DIR = path.join(root, 'memory');
});
afterEach(async () => {
	delete process.env.MEMORY_DIR;
	await rm(root, { recursive: true, force: true });
});

const line = (over: Partial<UsageLine> = {}): UsageLine => ({
	ts: new Date().toISOString(),
	kind: 'memory',
	model: 'grok-4.7',
	outcome: 'written',
	key: 'own',
	input_tokens: 10,
	output_tokens: 5,
	reasoning_tokens: 2,
	cost_usd: 0.25,
	cost_source: 'ticks',
	...over
});

const mode = async (p: string) => (await stat(p)).mode & 0o777;

describe('memory store', () => {
	it('usage dir sits next to the memory dir', () => {
		expect(usageDir()).toBe(path.join(root, 'usage'));
		expect(memoryDir()).toBe(path.join(root, 'memory'));
	});

	it('writes atomically with .prev, modes 600/700, and reads back trimmed', async () => {
		expect(await readMemory('alice')).toBe('');
		expect(await writeMemoryAtomic('alice', '#MEM v1\n@ID\n- one')).toBe(true);
		expect(await writeMemoryAtomic('alice', '#MEM v1\n@ID\n- two')).toBe(true);
		const file = path.join(memoryDir(), 'alice.md');
		expect(await readMemory('alice')).toBe('#MEM v1\n@ID\n- two');
		expect(await readFile(`${file}.prev`, 'utf8')).toContain('- one');
		expect(await mode(file)).toBe(0o600);
		expect(await mode(`${file}.prev`)).toBe(0o600);
		expect(await mode(memoryDir())).toBe(0o700);
	});

	it('writeRejected keeps only the last candidate, mode 600', async () => {
		await writeRejected('alice', 'first');
		await writeRejected('alice', 'second');
		const f = path.join(memoryDir(), 'alice.md.rejected');
		expect((await readFile(f, 'utf8')).trim()).toBe('second');
		expect(await mode(f)).toBe(0o600);
	});

	it('an unsafe id is a no-op everywhere', async () => {
		for (const id of ['../evil', 'a/b', '', 'x'.repeat(65), 'a b']) {
			expect(await writeMemoryAtomic(id, 'x')).toBe(false);
			expect(await readMemory(id)).toBe('');
			await writeRejected(id, 'x');
			await appendUsage(id, line());
			expect(await usageToday(id)).toBe(0);
		}
		await expect(stat(memoryDir())).rejects.toThrow();
		await expect(stat(usageDir())).rejects.toThrow();
	});

	it('usage lines hold figures only (no text) and sum per UTC day', async () => {
		await appendUsage('alice', line());
		await appendUsage('alice', line({ cost_usd: 0.5 }));
		await appendUsage('alice', line({ ts: '2020-01-01T00:00:00.000Z', cost_usd: 9 }));
		const f = path.join(usageDir(), 'alice.jsonl');
		const rows = (await readFile(f, 'utf8'))
			.trim()
			.split('\n')
			.map((l) => JSON.parse(l));
		expect(Object.keys(rows[0]).sort()).toEqual(
			[
				'cost_source',
				'cost_usd',
				'input_tokens',
				'key',
				'kind',
				'model',
				'outcome',
				'output_tokens',
				'reasoning_tokens',
				'ts'
			].sort()
		);
		expect(await mode(f)).toBe(0o600);
		expect(await usageToday('alice')).toBeCloseTo(0.75, 6);
	});

	it('a torn usage line is ignored', async () => {
		await appendUsage('alice', line());
		const f = path.join(usageDir(), 'alice.jsonl');
		await writeFile(
			f,
			(await readFile(f, 'utf8')) + `{"ts":"${new Date().toISOString()}","cost_us`,
			'utf8'
		);
		expect(await usageToday('alice')).toBeCloseTo(0.25, 6);
	});
});

describe('writeMemoryAtomic backup (no copyFile / fchown)', () => {
	it('keeps the previous content in .prev and the new content in the main file', async () => {
		await writeMemoryAtomic('bob', 'first');
		await writeMemoryAtomic('bob', 'second');
		const file = path.join(memoryDir(), 'bob.md');
		expect(await readFile(file, 'utf8')).toBe('second\n');
		expect(await readFile(`${file}.prev`, 'utf8')).toBe('first\n');
		expect(await mode(`${file}.prev`)).toBe(0o600);
	});

	it('first write works and creates no .prev', async () => {
		expect(await writeMemoryAtomic('carol', 'only')).toBe(true);
		const file = path.join(memoryDir(), 'carol.md');
		expect(await readFile(file, 'utf8')).toBe('only\n');
		await expect(stat(`${file}.prev`)).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('never calls copyFile', async () => {
		await writeMemoryAtomic('dave', 'one');
		await writeMemoryAtomic('dave', 'two');
		expect(copyFileSpy).not.toHaveBeenCalled();
		expect(await readMemory('dave')).toBe('two');
	});
});

describe('localMemoryEnabled (the one server-side verdict)', () => {
	const row = (over: Record<string, unknown> = {}) =>
		({
			id: 'amy',
			label: 'amy',
			role: 'user',
			voiceKey: 'k'.repeat(32),
			hermesApiBase: '',
			hermesApiKey: '',
			hermesSessionKey: 's',
			enabled: true,
			createdAt: '',
			updatedAt: '',
			hermesEnabled: false,
			reviewConversationForMemory: true,
			xaiApiKey: 'xai-own-key-0123456789abcdef',
			...over
		}) as unknown as Binding;

	afterEach(() => {
		delete process.env.XAI_API_KEY;
		delete process.env.VOICE_PROVIDER;
	});

	it('on only when flag, no Hermes, xAI and a usable key all hold', () => {
		expect(localMemoryEnabled(row())).toBe(true);
		expect(localMemoryEnabled(row({ reviewConversationForMemory: false }))).toBe(false);
		expect(localMemoryEnabled(row({ hermesEnabled: true }))).toBe(false);
		expect(localMemoryEnabled(row({ id: '../x' }))).toBe(false);
		process.env.VOICE_PROVIDER = 'openai';
		expect(localMemoryEnabled(row())).toBe(false);
	});

	it('key rules: own key, shared fallback only when there is none, invalid own key disables', () => {
		expect(resolveMemoryXaiKey(row())).toEqual({
			key: 'xai-own-key-0123456789abcdef',
			source: 'own'
		});
		expect(resolveMemoryXaiKey(row({ xaiApiKey: '' }))).toBeNull();
		process.env.XAI_API_KEY = 'xai-shared-key-0123456789abcd';
		expect(resolveMemoryXaiKey(row({ xaiApiKey: '' }))).toEqual({
			key: 'xai-shared-key-0123456789abcd',
			source: 'global'
		});
		expect(resolveMemoryXaiKey(row({ xaiApiKey: 'bad key' }))).toBeNull();
		expect(localMemoryEnabled(row({ xaiApiKey: 'bad key' }))).toBe(false);
	});
});
