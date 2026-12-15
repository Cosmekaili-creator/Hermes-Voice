/**
 * Disk + policy layer of the voice-only local memory (see spec.js for the format).
 *
 * - `data/memory/<bindingId>.md`        the current memory file (mode 600, dir 700)
 * - `data/memory/<bindingId>.md.prev`   the file as it was before the last write
 * - `data/memory/<bindingId>.md.rejected` the last candidate the validator refused (tuning aid)
 * - `data/usage/<bindingId>.jsonl`      one cost line per condenser call (never any text);
 *                                       the directory sits NEXT TO the memory directory
 *
 * Every function that takes a binding id validates it with SAFE_BINDING_ID_RE first
 * (path-traversal defence — ids come from an owner-editable file) and fails closed.
 * Nothing here ever throws to the caller.
 */
import { chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { getActiveProvider } from '#lib/providers/active.server.ts';
import { bindingXaiKey, hermesOff, personaFromBinding, type Binding } from '../bindings.server';
import { readEnvTrimmed } from '../runtimeEnv.server';
import { SAFE_BINDING_ID_RE } from '../tasks/store.server';

export function memoryDir(): string {
	const fromEnv = readEnvTrimmed('MEMORY_DIR');
	if (fromEnv) return path.resolve(fromEnv);
	return path.join(process.cwd(), 'data', 'memory');
}

/** Sibling of the memory directory (`data/usage` by default). */
export function usageDir(): string {
	return path.join(path.dirname(memoryDir()), 'usage');
}

function memoryPath(id: string): string {
	return path.join(memoryDir(), `${id}.md`);
}

async function ensureDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	try {
		await chmod(dir, 0o700);
	} catch {
		/* not the owner — non-fatal */
	}
}

/** The stored memory ('' when absent, unreadable or the id is unsafe). Never throws. */
export async function readMemory(id: string): Promise<string> {
	if (!SAFE_BINDING_ID_RE.test(id)) return '';
	try {
		return (await readFile(memoryPath(id), 'utf8')).trim();
	} catch {
		return '';
	}
}

/** Writes a file with an explicit 0o600 mode, atomically (tmp -> fsync -> rename). */
async function writeFileAtomic(filePath: string, text: string): Promise<void> {
	const tmp = `${filePath}.tmp-${randomUUID().slice(0, 8)}`;
	try {
		const handle = await open(tmp, 'w', 0o600);
		try {
			await handle.chmod(0o600);
			await handle.writeFile(text, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(tmp, filePath);
	} catch (err) {
		try {
			await unlink(tmp);
		} catch {
			/* ignore */
		}
		throw err;
	}
}

/** Keeps the previous file as `.prev`, then replaces the memory atomically. */
export async function writeMemoryAtomic(id: string, text: string): Promise<boolean> {
	if (!SAFE_BINDING_ID_RE.test(id)) return false;
	try {
		await ensureDir(memoryDir());
		const target = memoryPath(id);
		// No copyFile: libuv's copyfile calls fchown() on the destination, which the systemd
		// `SystemCallFilter=~@privileged` kills with SIGSYS (uncatchable). Read + atomic write instead.
		try {
			const previous = await readFile(target, 'utf8');
			await writeFileAtomic(`${target}.prev`, previous);
		} catch {
			/* no previous file yet (or backup failed: best effort, never blocks the write) */
		}
		await writeFileAtomic(target, `${text.trim()}\n`);
		return true;
	} catch {
		console.error(`hv-memory write failed binding=${safeLogId(id)}`);
		return false;
	}
}

/** The last rejected candidate, overwritten each time (owner tuning only; never served). */
export async function writeRejected(id: string, candidate: string): Promise<void> {
	if (!SAFE_BINDING_ID_RE.test(id)) return;
	try {
		await ensureDir(memoryDir());
		await writeFileAtomic(`${memoryPath(id)}.rejected`, `${candidate.trim()}\n`);
	} catch {
		/* best effort */
	}
}

export type UsageLine = {
	ts: string;
	kind: 'memory';
	model: string;
	/** `written | unchanged | rejected:<code> | error:<code>` */
	outcome: string;
	key: 'own' | 'global' | 'none';
	input_tokens: number;
	output_tokens: number;
	reasoning_tokens: number;
	cost_usd: number;
	cost_source: string;
};

/** Appends one cost line (never any text) to `data/usage/<id>.jsonl`. */
export async function appendUsage(id: string, line: UsageLine): Promise<void> {
	if (!SAFE_BINDING_ID_RE.test(id)) return;
	try {
		await ensureDir(usageDir());
		const file = path.join(usageDir(), `${id}.jsonl`);
		const handle = await open(file, 'a', 0o600);
		try {
			await handle.chmod(0o600);
			await handle.writeFile(`${JSON.stringify(line)}\n`, 'utf8');
		} finally {
			await handle.close();
		}
	} catch {
		console.error(`hv-memory usage append failed binding=${safeLogId(id)}`);
	}
}

/** USD spent by this binding so far on the UTC day of `nowMs`, from its usage lines. */
export async function usageToday(id: string, nowMs: number = Date.now()): Promise<number> {
	if (!SAFE_BINDING_ID_RE.test(id)) return 0;
	let text: string;
	try {
		text = await readFile(path.join(usageDir(), `${id}.jsonl`), 'utf8');
	} catch {
		return 0;
	}
	const day = new Date(nowMs).toISOString().slice(0, 10);
	let sum = 0;
	for (const raw of text.split('\n')) {
		if (!raw.includes(day)) continue;
		try {
			const o = JSON.parse(raw) as { ts?: unknown; cost_usd?: unknown };
			if (typeof o.ts === 'string' && o.ts.startsWith(day) && typeof o.cost_usd === 'number') {
				sum += o.cost_usd;
			}
		} catch {
			/* ignore a torn line */
		}
	}
	return sum;
}

/** Safe to put in a log line. */
export function safeLogId(id: string): string {
	return id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
}

export type MemoryXaiKey = { key: string; source: 'own' | 'global' };

/**
 * The key the condenser call is billed to: the binding's own xAI key when set (an invalid
 * own key disables memory — never a silent fallback to the shared key), else the process-wide
 * `XAI_API_KEY`.
 */
export function resolveMemoryXaiKey(binding: Binding): MemoryXaiKey | null {
	const k = bindingXaiKey(binding);
	if (k.kind === 'own') return { key: k.key, source: 'own' };
	if (k.kind === 'invalid') return null;
	const shared = readEnvTrimmed('XAI_API_KEY');
	return shared ? { key: shared, source: 'global' } : null;
}

/**
 * The single server-side decision "does this binding keep local memory": the flag, no Hermes
 * backend, the xAI provider, and a usable key. The browser is TOLD this
 * (page data `memoryEnabled`) and never re-derives it.
 */
export function localMemoryEnabled(binding: Binding): boolean {
	const persona = personaFromBinding(binding);
	return (
		persona.reviewConversationForMemory &&
		hermesOff(binding) &&
		SAFE_BINDING_ID_RE.test(binding.id) &&
		getActiveProvider() === 'xai' &&
		resolveMemoryXaiKey(binding) !== null
	);
}
