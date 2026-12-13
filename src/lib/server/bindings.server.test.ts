import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	bindingXaiKey,
	hermesOff,
	loadBindings,
	normalizeSessionKey,
	personaFromBinding,
	redactBinding,
	writeBindingsAtomic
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

describe('per-binding xaiApiKey', () => {
	let dir: string;
	const OWN = 'xai-REPLACE_ME_0123456789abcdef';

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'hv-bindings-xai-'));
		process.env.BINDINGS_FILE = path.join(dir, 'bindings.json');
	});

	afterEach(async () => {
		delete process.env.BINDINGS_FILE;
		await rm(dir, { recursive: true, force: true });
	});

	async function load(row: Record<string, unknown>) {
		await writeFile(
			process.env.BINDINGS_FILE!,
			JSON.stringify({ version: 1, users: [row] }),
			'utf8'
		);
		const loaded = await loadBindings();
		if (loaded.status !== 'ok') throw new Error('expected ok load');
		return loaded.file.users[0]!;
	}

	it('a row without the key does not gain it (no own property at all)', async () => {
		const b = await load(rawBindingRow());
		expect(Object.prototype.hasOwnProperty.call(b, 'xaiApiKey')).toBe(false);
		expect(bindingXaiKey(b)).toEqual({ kind: 'global' });
		expect(redactBinding(b).xaiApiKeySet).toBe(false);
		expect(redactBinding(b).xaiApiKeyHint).toBe('');
	});

	it('empty / whitespace / non-string values are treated as absent', async () => {
		for (const v of ['', '   ', 5, null, {}]) {
			const b = await load(rawBindingRow({ xaiApiKey: v }));
			expect(Object.prototype.hasOwnProperty.call(b, 'xaiApiKey')).toBe(false);
		}
	});

	it('bindingXaiKey: own / invalid shapes', () => {
		expect(bindingXaiKey({ xaiApiKey: OWN })).toEqual({ kind: 'own', key: OWN });
		expect(bindingXaiKey({})).toEqual({ kind: 'global' });
		expect(bindingXaiKey({ xaiApiKey: 'short' }).kind).toBe('invalid');
		expect(bindingXaiKey({ xaiApiKey: 'x'.repeat(513) }).kind).toBe('invalid');
		expect(bindingXaiKey({ xaiApiKey: 'xai-has space 0123456789abc' }).kind).toBe('invalid');
		expect(bindingXaiKey({ xaiApiKey: 'xai-has\nnewline0123456789' }).kind).toBe('invalid');
		expect(bindingXaiKey({ xaiApiKey: 'xai-has\rreturn0123456789' }).kind).toBe('invalid');
		expect(bindingXaiKey({ xaiApiKey: 'x'.repeat(512) }).kind).toBe('own');
	});

	it('a malformed stored key is kept (never dropped) and reads as invalid', async () => {
		const b = await load(rawBindingRow({ xaiApiKey: 'tiny' }));
		expect(b.xaiApiKey).toBe('tiny');
		expect(bindingXaiKey(b).kind).toBe('invalid');
		const r = redactBinding(b);
		expect(r.xaiApiKeySet).toBe(true);
		expect(r.xaiApiKeyValid).toBe(false);
	});

	it('redactBinding exposes set/hint/valid and never the key itself', async () => {
		const b = await load(rawBindingRow({ xaiApiKey: OWN }));
		const r = redactBinding(b);
		expect(r.xaiApiKeySet).toBe(true);
		expect(r.xaiApiKeyValid).toBe(true);
		expect(r.xaiApiKeyHint).toBe(`…${OWN.slice(-4)}`);
		expect(JSON.stringify(r)).not.toContain(OWN);
		expect(r).not.toHaveProperty('xaiApiKey');
	});

	it('personaFromBinding never carries the key and carries the four new fields', async () => {
		const b = await load(
			rawBindingRow({
				xaiApiKey: OWN,
				customInstructions: 'notes',
				idleCheckInMs: 30000,
				speechSpeed: 1.1,
				spokenLocale: 'fr'
			})
		);
		const p = personaFromBinding(b);
		expect(p).not.toHaveProperty('xaiApiKey');
		expect(JSON.stringify(p)).not.toContain(OWN);
		expect(p).toMatchObject({
			customInstructions: 'notes',
			idleCheckInMs: 30000,
			speechSpeed: 1.1,
			spokenLocale: 'fr'
		});
	});
});

describe('file-only fields survive a bindings write', () => {
	let dir: string;
	const OWN = 'xai-REPLACE_ME_0123456789abcdef';

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'hv-bindings-mut-'));
		process.env.BINDINGS_FILE = path.join(dir, 'bindings.json');
	});

	afterEach(async () => {
		delete process.env.BINDINGS_FILE;
		await rm(dir, { recursive: true, force: true });
	});

	it('a row with the key and voice options round-trips through a load and write', async () => {
		await writeFile(
			process.env.BINDINGS_FILE!,
			JSON.stringify({
				version: 1,
				users: [rawBindingRow({ xaiApiKey: OWN, speechSpeed: 1.1, spokenLocale: 'fr' })]
			}),
			'utf8'
		);
		const loaded = await loadBindings();
		if (loaded.status !== 'ok') throw new Error('expected ok load');
		const written = await writeBindingsAtomic({
			version: 1,
			users: loaded.file.users.map((u) => ({ ...u, label: 'renamed' }))
		});
		expect(written.ok).toBe(true);
		const raw = JSON.parse(await readFile(process.env.BINDINGS_FILE!, 'utf8')) as {
			users: Record<string, unknown>[];
		};
		expect(raw.users[0]!.xaiApiKey).toBe(OWN);
		expect(raw.users[0]!.speechSpeed).toBe(1.1);
		expect(raw.users[0]!.spokenLocale).toBe('fr');
		expect(raw.users[0]!.label).toBe('renamed');
	});
});
