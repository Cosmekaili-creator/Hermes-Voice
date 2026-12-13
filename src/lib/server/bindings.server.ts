import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_PERSONA, normalizePersona, type VoicePersona } from '#lib/persona/types.ts';
import { safeEqualStr } from '#lib/server/cryptoEqual.server.ts';
import {
	applyEnvUpdatesInProcess,
	writeEnvFileAtomic,
	type EnvWriteResult
} from '#lib/server/envFile.server.ts';
import { readEnvTrimmed } from '#lib/server/runtimeEnv.server.ts';

export type BindingRole = 'owner' | 'user';

export type Binding = {
	id: string;
	label: string;
	role: BindingRole;
	voiceKey: string;
	hermesApiBase: string;
	hermesApiKey: string;
	hermesSessionKey: string;
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
	/**
	 * Optional per-binding xAI API key (file-only, server-side only). When set, this binding's
	 * realtime sessions are minted with it instead of the shared `XAI_API_KEY`, so usage bills
	 * to that key. Deliberately NOT part of VoicePersona: it must never reach hooks/locals,
	 * page data or the browser, and no HTTP route ever writes it.
	 */
	xaiApiKey?: string;
} & VoicePersona;

export type BindingsFile = {
	version: 1;
	users: Binding[];
};

export type RedactedBinding = {
	id: string;
	label: string;
	role: BindingRole;
	enabled: boolean;
	hermesApiBase: string;
	voiceKeySet: boolean;
	voiceKeyHint: string;
	hermesApiKeySet: boolean;
	hermesApiKeyHint: string;
	hermesSessionKeySet: boolean;
	hermesSessionKeyHint: string;
	xaiApiKeySet: boolean;
	xaiApiKeyHint: string;
	/** Only meaningful when `xaiApiKeySet`: false means the stored value has an unusable shape. */
	xaiApiKeyValid: boolean;
	createdAt: string;
	updatedAt: string;
} & VoicePersona;

export type BindingsLoad =
	| { status: 'ok'; file: BindingsFile }
	| { status: 'missing' }
	| { status: 'corrupt' }
	| { status: 'error' };

const DEFAULT_HERMES_BASE = 'http://127.0.0.1:8642';
const DEFAULT_SESSION_KEY = 'agent:main:voice';

export function isMultiUserMode(): boolean {
	return readEnvTrimmed('MULTI_USER') === '1';
}

export function resolveBindingsPath(): string {
	const fromEnv = readEnvTrimmed('BINDINGS_FILE');
	if (fromEnv) return path.resolve(fromEnv);
	return path.join(process.cwd(), 'data', 'bindings.json');
}

export function hintLast4(value: string): string {
	const t = value.trim();
	if (t.length <= 4) return '••••';
	return `…${t.slice(-4)}`;
}

export function redactBinding(b: Binding): RedactedBinding {
	return {
		id: b.id,
		label: b.label,
		role: b.role,
		enabled: b.enabled,
		hermesApiBase: b.hermesApiBase,
		voiceKeySet: Boolean(b.voiceKey),
		voiceKeyHint: b.voiceKey ? hintLast4(b.voiceKey) : '',
		hermesApiKeySet: Boolean(b.hermesApiKey),
		hermesApiKeyHint: b.hermesApiKey ? hintLast4(b.hermesApiKey) : '',
		hermesSessionKeySet: Boolean(b.hermesSessionKey),
		hermesSessionKeyHint: b.hermesSessionKey ? hintLast4(b.hermesSessionKey) : '',
		xaiApiKeySet: Boolean(b.xaiApiKey),
		xaiApiKeyHint: b.xaiApiKey ? hintLast4(b.xaiApiKey) : '',
		xaiApiKeyValid: bindingXaiKey(b).kind !== 'invalid',
		createdAt: b.createdAt,
		updatedAt: b.updatedAt,
		// Persona fields are not secret — pass through verbatim.
		...personaFromBinding(b)
	};
}

export type BindingXaiKey = { kind: 'global' } | { kind: 'own'; key: string } | { kind: 'invalid' };

/**
 * How this binding's xAI realtime session is to be minted. `global` = no own key (use the
 * process-wide `XAI_API_KEY`); `own` = a plausibly-shaped key (16-512 printable ASCII, no
 * whitespace); `invalid` = a key is present but unusable. `invalid` must FAIL the mint rather
 * than fall back to the shared key, or a typo would silently move billing to the owner.
 */
export function bindingXaiKey(b: Pick<Binding, 'xaiApiKey'>): BindingXaiKey {
	const raw = b.xaiApiKey;
	if (raw === undefined || raw === '') return { kind: 'global' };
	if (raw.length >= 16 && raw.length <= 512 && /^[\x21-\x7E]+$/.test(raw)) {
		return { kind: 'own', key: raw };
	}
	return { kind: 'invalid' };
}

/** True when this binding runs voice-only (no Hermes Agent backend). Server-side gate. */
export function hermesOff(b: Binding): boolean {
	return b.hermesEnabled === false;
}

/** The one conversion point from a Binding to the client-safe VoicePersona it carries. */
export function personaFromBinding(b: Binding): VoicePersona {
	return {
		assistantName: b.assistantName,
		addressName: b.addressName,
		formalAddress: b.formalAddress,
		patientSilence: b.patientSilence,
		autoGreet: b.autoGreet,
		handsFreeSilenceMs: b.handsFreeSilenceMs,
		defaultTalkMode: b.defaultTalkMode,
		reviewConversationForMemory: b.reviewConversationForMemory,
		voiceId: b.voiceId,
		hermesEnabled: b.hermesEnabled,
		customInstructions: b.customInstructions,
		idleCheckInMs: b.idleCheckInMs,
		speechSpeed: b.speechSpeed,
		spokenLocale: b.spokenLocale
	};
}

function normalizeBinding(raw: unknown): Binding | null {
	if (!raw || typeof raw !== 'object') return null;
	const o = raw as Record<string, unknown>;
	const id = typeof o.id === 'string' ? o.id.trim() : '';
	const label = typeof o.label === 'string' ? o.label.trim() : '';
	const role = o.role === 'owner' || o.role === 'user' ? o.role : null;
	const voiceKey = typeof o.voiceKey === 'string' ? o.voiceKey.trim() : '';
	const hermesApiBase = typeof o.hermesApiBase === 'string' ? o.hermesApiBase.trim() : '';
	const hermesApiKey = typeof o.hermesApiKey === 'string' ? o.hermesApiKey.trim() : '';
	const hermesSessionKey =
		typeof o.hermesSessionKey === 'string' && o.hermesSessionKey.trim()
			? o.hermesSessionKey.trim()
			: DEFAULT_SESSION_KEY;
	const enabled = o.enabled !== false;
	const createdAt = typeof o.createdAt === 'string' ? o.createdAt : new Date().toISOString();
	const updatedAt = typeof o.updatedAt === 'string' ? o.updatedAt : createdAt;
	// Persona first: `hermesEnabled: false` makes the Hermes base/key optional (stored as '').
	const persona = normalizePersona(o);
	// Raw (not shape-validated) so a mistyped key survives the next owner write; bindingXaiKey()
	// rejects it at use. Dropping it here would silently switch that user to the shared key.
	const xaiApiKey =
		typeof o.xaiApiKey === 'string' && o.xaiApiKey.trim() ? o.xaiApiKey.trim().slice(0, 1024) : '';
	if (!id || !label || !role || !voiceKey) return null;
	if (persona.hermesEnabled && (!hermesApiBase || !hermesApiKey)) return null;
	return {
		id,
		label,
		role,
		voiceKey,
		hermesApiBase: hermesApiBase.replace(/\/$/, ''),
		hermesApiKey,
		hermesSessionKey,
		enabled,
		createdAt,
		updatedAt,
		...(xaiApiKey ? { xaiApiKey } : {}),
		// Persona fields are optional in the JSON row — absent fields normalize to
		// DEFAULT_PERSONA, reproducing today's exact behavior for every existing binding.
		// This MUST stay wired in: the owner PATCH route (`{ ...current, ...updates }`)
		// round-trips through this normalizer on every write, so dropping this spread
		// would silently erase persona on the next unrelated field edit.
		...persona
	};
}

function parseBindingsFile(text: string): BindingsFile | 'corrupt' {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return 'corrupt';
	}
	if (!parsed || typeof parsed !== 'object') return 'corrupt';
	const version = (parsed as { version?: unknown }).version;
	const usersRaw = (parsed as { users?: unknown }).users;
	if (version !== 1 || !Array.isArray(usersRaw)) return 'corrupt';
	const users: Binding[] = [];
	for (const row of usersRaw) {
		const b = normalizeBinding(row);
		if (b) users.push(b);
	}
	// File had rows but none valid → corrupt (never treat as empty seedable store).
	if (usersRaw.length > 0 && users.length === 0) return 'corrupt';
	return { version: 1, users };
}

/**
 * Load bindings store.
 * - missing: file absent (safe to seed)
 * - corrupt / error: fail closed — never overwrite via seed
 */
export async function loadBindings(): Promise<BindingsLoad> {
	const filePath = resolveBindingsPath();
	try {
		const text = await readFile(filePath, 'utf8');
		const parsed = parseBindingsFile(text);
		if (parsed === 'corrupt') return { status: 'corrupt' };
		return { status: 'ok', file: parsed };
	} catch (err) {
		const code =
			err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : '';
		if (code === 'ENOENT') return { status: 'missing' };
		console.error('bindings read failed');
		return { status: 'error' };
	}
}

/** @deprecated Prefer loadBindings(); missing → empty for callers that only seed. */
export async function readBindings(): Promise<BindingsFile> {
	const loaded = await loadBindings();
	if (loaded.status === 'ok') return loaded.file;
	return { version: 1, users: [] };
}

export type BindingsWriteResult =
	{ ok: true; path: string } | { ok: false; code: 'bindings_write_failed'; message?: string };

export async function writeBindingsAtomic(next: BindingsFile): Promise<BindingsWriteResult> {
	const filePath = resolveBindingsPath();
	const dir = path.dirname(filePath);
	const tmpPath = path.join(dir, `.bindings.${process.pid}.${Date.now()}.tmp`);

	try {
		await mkdir(dir, { recursive: true });
		const payload = JSON.stringify({ version: 1, users: next.users }, null, 2) + '\n';
		const handle = await open(tmpPath, 'w', 0o600);
		try {
			await handle.writeFile(payload, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(tmpPath, filePath);
		return { ok: true, path: filePath };
	} catch (err) {
		try {
			await unlink(tmpPath);
		} catch {
			/* ignore */
		}
		const message = err instanceof Error ? err.message : 'write failed';
		console.error(`bindings write failed: ${message}`);
		return { ok: false, code: 'bindings_write_failed', message };
	}
}

export function findOwner(users: Binding[]): Binding | null {
	return users.find((u) => u.role === 'owner') ?? null;
}

export function voiceKeyTaken(users: Binding[], voiceKey: string, exceptId?: string): boolean {
	for (const u of users) {
		if (exceptId && u.id === exceptId) continue;
		if (safeEqualStr(u.voiceKey, voiceKey)) return true;
	}
	return false;
}

type EnvSeed = {
	voiceKey: string;
	hermesApiBase: string;
	hermesApiKey: string;
	hermesSessionKey: string;
};

/** Full seed required to import multi-user owner row. */
function readEnvSeed(): EnvSeed | null {
	const voiceKey = readEnvTrimmed('VOICE_URL_KEY');
	const hermesApiKey = readEnvTrimmed('HERMES_API_KEY');
	if (!voiceKey || !hermesApiKey) return null;
	const hermesApiBase =
		readEnvTrimmed('HERMES_API_BASE')?.replace(/\/$/, '') || DEFAULT_HERMES_BASE;
	const hermesSessionKey = readEnvTrimmed('HERMES_SESSION_KEY') || DEFAULT_SESSION_KEY;
	return { voiceKey, hermesApiBase, hermesApiKey, hermesSessionKey };
}

function ownerFromSeed(seed: EnvSeed): Binding {
	const now = new Date().toISOString();
	return {
		id: randomUUID(),
		label: 'Owner',
		role: 'owner',
		voiceKey: seed.voiceKey,
		hermesApiBase: seed.hermesApiBase,
		hermesApiKey: seed.hermesApiKey,
		hermesSessionKey: seed.hermesSessionKey,
		enabled: true,
		createdAt: now,
		updatedAt: now,
		...DEFAULT_PERSONA
	};
}

/**
 * Ensure bindings store exists with at least the env-seeded owner when empty/missing.
 * Corrupt or unreadable stores fail closed — never overwrite with a re-seed.
 */
export async function ensureBindingsImported(): Promise<
	{ ok: true; file: BindingsFile } | { ok: false; code: string }
> {
	const loaded = await loadBindings();
	if (loaded.status === 'corrupt') return { ok: false, code: 'bindings_corrupt' };
	if (loaded.status === 'error') return { ok: false, code: 'bindings_read_failed' };
	if (loaded.status === 'ok' && loaded.file.users.length > 0) {
		return { ok: true, file: loaded.file };
	}

	const seed = readEnvSeed();
	if (!seed) return { ok: false, code: 'bindings_seed_incomplete' };

	// Re-check before write (create-if-absent).
	const again = await loadBindings();
	if (again.status === 'corrupt') return { ok: false, code: 'bindings_corrupt' };
	if (again.status === 'error') return { ok: false, code: 'bindings_read_failed' };
	if (again.status === 'ok' && again.file.users.length > 0) {
		return { ok: true, file: again.file };
	}

	const file: BindingsFile = { version: 1, users: [ownerFromSeed(seed)] };
	const written = await writeBindingsAtomic(file);
	if (!written.ok) return { ok: false, code: written.code };
	return { ok: true, file };
}

/**
 * Single-user synthetic binding from process.env-first env.
 * Auth only needs VOICE_URL_KEY (Hermes may be empty until configured).
 */
export function syntheticEnvBinding(): Binding | null {
	const voiceKey = readEnvTrimmed('VOICE_URL_KEY');
	if (!voiceKey) return null;
	const now = new Date().toISOString();
	return {
		id: 'env',
		label: 'Owner',
		role: 'owner',
		voiceKey,
		hermesApiBase: readEnvTrimmed('HERMES_API_BASE')?.replace(/\/$/, '') || DEFAULT_HERMES_BASE,
		hermesApiKey: readEnvTrimmed('HERMES_API_KEY') || '',
		hermesSessionKey: readEnvTrimmed('HERMES_SESSION_KEY') || DEFAULT_SESSION_KEY,
		enabled: true,
		createdAt: now,
		updatedAt: now,
		...DEFAULT_PERSONA
	};
}

/** Owner voice/Hermes → managed .env so disable MULTI_USER falls back safely. */
export async function syncOwnerToEnv(owner: Binding): Promise<EnvWriteResult> {
	// An owner row with hermesEnabled=false may carry empty Hermes fields: write only the voice
	// key and leave any existing HERMES_* lines (file and process env) untouched.
	const updates: Record<string, string> =
		owner.hermesEnabled === false
			? { VOICE_URL_KEY: owner.voiceKey }
			: {
					VOICE_URL_KEY: owner.voiceKey,
					HERMES_API_BASE: owner.hermesApiBase,
					HERMES_API_KEY: owner.hermesApiKey,
					HERMES_SESSION_KEY: owner.hermesSessionKey || DEFAULT_SESSION_KEY
				};
	const written = await writeEnvFileAtomic(updates);
	if (written.ok) applyEnvUpdatesInProcess(updates);
	return written;
}

/**
 * Resolve a binding by id, applying the same `enabled` filtering `resolveBinding()`
 * (auth.ts) applies during authentication — a disabled row must never be resolvable here
 * either, even by id. Placed here (not physically beside `resolveBinding`, which lives in
 * auth.ts) per this module's role as the single source of binding-lookup logic; auth.ts
 * already imports from this file, not the other way around, so putting an auth-shaped
 * helper in auth.ts would invert that dependency.
 */
export async function getBindingById(id: string): Promise<Binding | null> {
	if (!isMultiUserMode()) {
		const synthetic = syntheticEnvBinding();
		return synthetic && id === 'env' ? synthetic : null;
	}
	const imported = await ensureBindingsImported();
	if (!imported.ok) return null;
	return imported.file.users.find((u) => u.id === id && u.enabled) ?? null;
}

export function defaultSessionKey(): string {
	return DEFAULT_SESSION_KEY;
}

export function defaultHermesBase(): string {
	return DEFAULT_HERMES_BASE;
}

// C0 + C1 control characters — same class `persona/types.ts`'s CONTROL_CHARS_RE /
// normalizeVoiceId strip/reject, kept as a local copy since this module is server-only
// and persona/types.ts is deliberately client-safe (no cross-import needed either way).
// eslint-disable-next-line no-control-regex
const SESSION_KEY_CONTROL_CHARS_RE = /[\x00-\x1F\x7F-\x9F]/;

/**
 * Validates `HERMES_SESSION_KEY` input for `/api/settings/save` (chunk A5). Rejects any
 * control character — including `\r`/`\n`, the same env-injection vector guarded by
 * `normalizeVoiceId` / `writeEnvFileAtomic`'s newline rejection (see A6) — outright
 * rather than stripping, so a rejected value can never silently pass through truncated.
 * Trimmed; empty → null.
 */
export function normalizeSessionKey(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	if (SESSION_KEY_CONTROL_CHARS_RE.test(raw)) return null;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export { safeEqualStr, readEnvTrimmed };
