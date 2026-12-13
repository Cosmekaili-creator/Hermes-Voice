import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	hermesOff,
	loadBindings,
	normalizeSessionKey,
	personaFromBinding,
	redactBinding
} from './bindings.server';

describe('normalizeSessionKey', () => {
	it('accepts a plain session key', () => {
		expect(normalizeSessionKey('agent:main:voice')).toBe('agent:main:voice');
	});

	it('trims surrounding whitespace', () => {
		expect(normalizeSessionKey('  agent:main:voice  ')).toBe('agent:main:voice');
	});

	it('rejects embedded \\n outright (env-injection guard)', () => {
		expect(normalizeSessionKey('agent:main\nXAI_API_KEY=evil')).toBeNull();
	});

	it('rejects embedded \\r outright (env-injection guard)', () => {
		expect(normalizeSessionKey('agent:main\rXAI_API_KEY=evil')).toBeNull();
	});

	it('rejects other control characters', () => {
		expect(normalizeSessionKey('agent\x00main')).toBeNull();
	});

	it('rejects an empty or whitespace-only string', () => {
		expect(normalizeSessionKey('')).toBeNull();
		expect(normalizeSessionKey('   ')).toBeNull();
	});

	it('rejects non-string input', () => {
		expect(normalizeSessionKey(42)).toBeNull();
		expect(normalizeSessionKey(null)).toBeNull();
		expect(normalizeSessionKey(undefined)).toBeNull();
	});
});

function rawBindingRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const now = new Date().toISOString();
	return {
		id: randomUUID(),
		label: 'Test user',
		role: 'owner',
		voiceKey: 'voice-key',
		hermesApiBase: 'http://127.0.0.1:8642',
		hermesApiKey: 'hermes-key',
		hermesSessionKey: 'agent:main:voice',
		enabled: true,
		createdAt: now,
		updatedAt: now,
		...overrides
	};
}

describe('hermesEnabled: false rows', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'hv-bindings-off-'));
		process.env.BINDINGS_FILE = path.join(dir, 'bindings.json');
	});

	afterEach(async () => {
		delete process.env.BINDINGS_FILE;
		await rm(dir, { recursive: true, force: true });
	});

	async function write(rows: Record<string, unknown>[]) {
		await writeFile(
			process.env.BINDINGS_FILE!,
			JSON.stringify({ version: 1, users: rows }),
			'utf8'
		);
	}

	const noHermes = {
		hermesApiBase: undefined,
		hermesApiKey: undefined,
		hermesSessionKey: undefined
	};

	it('accepts an off row without Hermes fields (empty base/key, default session key)', async () => {
		await write([rawBindingRow({ ...noHermes, hermesEnabled: false })]);
		const loaded = await loadBindings();
		expect(loaded.status).toBe('ok');
		if (loaded.status !== 'ok') return;
		const [u] = loaded.file.users;
		expect(u!.hermesEnabled).toBe(false);
		expect(u!.hermesApiBase).toBe('');
		expect(u!.hermesApiKey).toBe('');
		expect(u!.hermesSessionKey).toBe('agent:main:voice');
		expect(hermesOff(u!)).toBe(true);
	});

	it('drops the same row when the flag is absent, and the file is then corrupt (fail closed)', async () => {
		await write([rawBindingRow({ ...noHermes })]);
		expect((await loadBindings()).status).toBe('corrupt');
	});

	it('a file with only off rows is not corrupt', async () => {
		await write([
			rawBindingRow({ ...noHermes, hermesEnabled: false }),
			rawBindingRow({ ...noHermes, hermesEnabled: false, role: 'user', voiceKey: 'second-key' })
		]);
		const loaded = await loadBindings();
		expect(loaded.status).toBe('ok');
		if (loaded.status === 'ok') expect(loaded.file.users).toHaveLength(2);
	});

	it('an off row that still has Hermes fields keeps base/key', async () => {
		await write([rawBindingRow({ hermesEnabled: false })]);
		const loaded = await loadBindings();
		if (loaded.status !== 'ok') throw new Error('expected ok');
		const [u] = loaded.file.users;
		expect(u!.hermesEnabled).toBe(false);
		expect(u!.hermesApiBase).toBe('http://127.0.0.1:8642');
		expect(u!.hermesApiKey).toBe('hermes-key');
	});

	it('hermesOff is false for an on row and for a row without the field (legacy objects)', async () => {
		await write([rawBindingRow()]);
		const loaded = await loadBindings();
		if (loaded.status !== 'ok') throw new Error('expected ok');
		const [u] = loaded.file.users;
		expect(u!.hermesEnabled).toBe(true);
		expect(hermesOff(u!)).toBe(false);
		expect(hermesOff({ ...u!, hermesEnabled: undefined } as never)).toBe(false);
	});

	it('personaFromBinding and redactBinding include the field', async () => {
		await write([rawBindingRow({ hermesEnabled: false })]);
		const loaded = await loadBindings();
		if (loaded.status !== 'ok') throw new Error('expected ok');
		const [u] = loaded.file.users;
		expect(personaFromBinding(u!).hermesEnabled).toBe(false);
		expect(redactBinding(u!).hermesEnabled).toBe(false);
	});
});
