/**
 * Background condenser for the voice-only local memory: turns the latest transcript chunk(s)
 * plus the current memory file into an updated file through the xAI Responses API, validates
 * the reply (spec.js `validateMemory`) and stores it.
 *
 * - One runner per binding: read-modify-write of a binding's file is never interleaved, and
 *   chunks that arrive while a call is running are COALESCED into the next single call.
 * - The call is billed to `resolveMemoryXaiKey(binding)`; the binding is re-resolved by id at
 *   run time so a rotated key is picked up. No key -> no call.
 * - No retry loop and no server requeue: a failed call drops its chunk (the client re-sends
 *   after a 429/503/network error; the memory simply catches up at the next flush).
 * - Nothing here logs transcript or memory text: one `hv-memory` line per call carries the
 *   binding id, an outcome code and token/cost figures only.
 */
import type { Locale } from '#lib/i18n/index.ts';
import type { TranscriptTurn } from '#lib/voice/transcriptLog.ts';
import { getBindingById, personaFromBinding } from '../bindings.server';
import { redactForLog } from '../logRedact';
import { readEnvTrimmed } from '../runtimeEnv.server';
import {
	buildCondenserUserMessage,
	buildResponsesRequest,
	condenserSystemPrompt,
	extractOutputText,
	extractUsage,
	normalizeModelOutput,
	pruneExpired,
	validateMemory
} from './spec.js';
import {
	appendUsage,
	localMemoryEnabled,
	readMemory,
	resolveMemoryXaiKey,
	safeLogId,
	usageToday,
	writeMemoryAtomic,
	writeRejected
} from './store.server';

/** Fixed constant (not deployer-configurable), so it needs no SSRF allowlist; the call is
 * server-side, so CSP is not involved either. */
export const XAI_RESPONSES_URL = 'https://api.x.ai/v1/responses';
export const CONDENSE_TIMEOUT_MS = 90_000;
/** Most chunks one binding may have waiting; beyond that the route answers 503. */
export const MAX_QUEUED_CHUNKS = 6;
/** Cap on the transcript text of ONE coalesced call (oldest turns dropped first). */
export const MAX_CONDENSE_INPUT_CHARS = 64_000;
const DEFAULT_MODEL = 'grok-4.7';
const DEFAULT_DAILY_USD_CAP = 1;
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const LOCALE_NAME: Record<Locale, string> = { en: 'English', fr: 'French', es: 'Spanish' };

export function memoryModel(): string {
	return readEnvTrimmed('MEMORY_MODEL') || DEFAULT_MODEL;
}

export function memoryEffort(): string {
	const raw = readEnvTrimmed('MEMORY_REASONING_EFFORT')?.toLowerCase();
	return raw && EFFORTS.includes(raw) ? raw : 'low';
}

/** `MEMORY_DAILY_USD_CAP` (positive number, default 1.00): per-binding spend ceiling per UTC day. */
export function memoryDailyUsdCap(): number {
	const raw = Number(readEnvTrimmed('MEMORY_DAILY_USD_CAP'));
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DAILY_USD_CAP;
}

type Chunk = {
	turns: TranscriptTurn[];
	today: string;
	locale: Locale;
};

type BindingQueue = {
	chunks: Chunk[];
	running: Promise<void> | null;
};

/** Consecutive rejected/failed runs per binding (warns at 3). Outlives the queue entry. */
const failureStreak = new Map<string, number>();

const queues = new Map<string, BindingQueue>();

function turnChars(turns: TranscriptTurn[]): number {
	return turns.reduce((n, t) => n + t.text.length + 8, 0);
}

/** Newest turns that fit `max` chars (keeps the order). */
function capNewest(turns: TranscriptTurn[], max: number): TranscriptTurn[] {
	let total = turnChars(turns);
	let from = 0;
	while (total > max && from < turns.length - 1) {
		total -= turns[from]!.text.length + 8;
		from += 1;
	}
	return turns.slice(from);
}

/**
 * Queues a transcript chunk for a binding and starts its runner if idle. Returns `'busy'`
 * (nothing queued) when the binding already has MAX_QUEUED_CHUNKS waiting.
 */
export function enqueueCondense(
	bindingId: string,
	turns: TranscriptTurn[],
	today: string,
	locale: Locale
): 'queued' | 'busy' {
	let q = queues.get(bindingId);
	if (!q) {
		q = { chunks: [], running: null };
		queues.set(bindingId, q);
	}
	if (q.chunks.length >= MAX_QUEUED_CHUNKS) return 'busy';
	q.chunks.push({ turns, today, locale });
	if (!q.running) startRunner(bindingId, q);
	return 'queued';
}

function startRunner(bindingId: string, queue: BindingQueue): void {
	queue.running = drain(bindingId, queue).finally(() => {
		queue.running = null;
		// A chunk that slipped in between the last loop check and here is not stranded.
		if (queue.chunks.length > 0) startRunner(bindingId, queue);
		else queues.delete(bindingId);
	});
}

/** Resolves when every queued/running condense call has finished (tests, graceful shutdown). */
export async function condenseIdle(): Promise<void> {
	while (true) {
		const running = [...queues.values()].map((q) => q.running).filter((p) => p !== null);
		if (running.length === 0) return;
		await Promise.allSettled(running);
	}
}

async function drain(bindingId: string, q: BindingQueue): Promise<void> {
	while (q.chunks.length > 0) {
		// Take EVERYTHING queued: one model call for all of it, in arrival order.
		const batch = q.chunks.splice(0, q.chunks.length);
		const turns = capNewest(
			batch.flatMap((c) => c.turns),
			MAX_CONDENSE_INPUT_CHARS
		);
		const last = batch[batch.length - 1]!;
		try {
			const ok = await runCondense(bindingId, turns, last.today, last.locale);
			noteRun(bindingId, ok);
		} catch {
			noteRun(bindingId, false);
			console.error(`hv-memory run crashed binding=${safeLogId(bindingId)}`);
		}
	}
}

function noteRun(bindingId: string, ok: boolean): void {
	if (ok) {
		failureStreak.delete(bindingId);
		return;
	}
	const n = (failureStreak.get(bindingId) ?? 0) + 1;
	failureStreak.set(bindingId, n);
	if (n === 3) {
		console.warn(
			`hv-memory warning binding=${safeLogId(bindingId)} 3 consecutive rejected/failed runs`
		);
	}
}

function charsOf(turns: TranscriptTurn[], role: 'user' | 'assistant'): number {
	return turns.filter((t) => t.role === role).reduce((n, t) => n + t.text.length, 0);
}

/** One condenser call. Returns false for a rejected/failed outcome (unchanged/written = true). */
async function runCondense(
	bindingId: string,
	turns: TranscriptTurn[],
	today: string,
	locale: Locale
): Promise<boolean> {
	const safeId = safeLogId(bindingId);
	const model = memoryModel();
	const baseUsage = {
		ts: new Date().toISOString(),
		kind: 'memory' as const,
		model,
		input_tokens: 0,
		output_tokens: 0,
		reasoning_tokens: 0,
		cost_usd: 0,
		cost_source: 'none'
	};
	const finish = async (
		outcome: string,
		key: 'own' | 'global' | 'none',
		usage: Partial<typeof baseUsage> = {},
		reason = ''
	) => {
		const line = { ...baseUsage, ...usage, outcome, key };
		await appendUsage(bindingId, line);
		console.log(
			`hv-memory binding=${safeId} outcome=${outcome} in=${line.input_tokens} out=${line.output_tokens}${
				reason ? ` reason=${reason}` : ''
			} usd=${line.cost_usd.toFixed(5)}`
		);
	};

	// Fresh binding by id: a rotated key or a flipped flag applies to the very next run.
	const binding = await getBindingById(bindingId);
	if (!binding || !localMemoryEnabled(binding)) {
		await finish('error:no_key', 'none');
		return false;
	}
	const resolved = resolveMemoryXaiKey(binding);
	if (!resolved) {
		await finish('error:no_key', 'none');
		return false;
	}
	const persona = personaFromBinding(binding);

	if ((await usageToday(bindingId)) >= memoryDailyUsdCap()) {
		await finish('error:daily_cap', resolved.source);
		return false;
	}

	const mode = 'companion';
	const storedPrev = await readMemory(bindingId);
	const prev = pruneExpired(storedPrev, today);
	const spoken = persona.spokenLocale ?? locale;
	const body = buildResponsesRequest({
		model,
		effort: memoryEffort(),
		system: condenserSystemPrompt(),
		user: buildCondenserUserMessage({
			mode,
			today,
			assistantName: persona.assistantName,
			addressName: persona.addressName,
			spokenLanguage: LOCALE_NAME[spoken],
			memory: prev,
			turns
		})
	});

	let res: Response;
	try {
		res = await fetch(XAI_RESPONSES_URL, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${resolved.key}`
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(CONDENSE_TIMEOUT_MS)
		});
	} catch (err) {
		const timedOut =
			err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
		await finish(timedOut ? 'error:timeout' : 'error:network', resolved.source);
		return false;
	}

	if (!res.ok) {
		let text = '';
		try {
			text = await res.text();
		} catch {
			/* ignore */
		}
		// The body may echo a key; never the request body (it holds the transcript).
		const reason = redactForLog(text).slice(0, 300).replace(/\s+/g, ' ');
		await finish(`error:http_${res.status}`, resolved.source, {}, reason);
		return false;
	}

	let json: unknown;
	try {
		json = await res.json();
	} catch {
		await finish('error:bad_json', resolved.source);
		return false;
	}
	const usage = extractUsage(json);
	const text = extractOutputText(json);
	if (text === null) {
		await finish('error:no_output', resolved.source, usage);
		return false;
	}

	const verdict = validateMemory({
		text,
		mode,
		prev,
		today,
		userChars: charsOf(turns, 'user')
	});

	if (verdict.kind === 'ok') {
		const stored = await writeMemoryAtomic(bindingId, verdict.memory);
		await finish(stored ? 'written' : 'error:write_failed', resolved.source, usage);
		return stored;
	}
	if (verdict.kind === 'unchanged') {
		// Expired follow-ups still leave the file even when the model changes nothing.
		if (storedPrev && storedPrev !== prev) {
			await writeMemoryAtomic(bindingId, prev);
		}
		await finish('unchanged', resolved.source, usage);
		return true;
	}
	await writeRejected(bindingId, normalizeModelOutput(text));
	await finish(`rejected:${verdict.code}`, resolved.source, usage);
	return false;
}
