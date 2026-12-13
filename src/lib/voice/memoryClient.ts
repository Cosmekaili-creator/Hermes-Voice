/**
 * Browser side of the voice-only local memory (the server decides whether it is on and tells
 * the page via `memoryEnabled`; nothing here re-derives that). Client-safe, no runes: kept out
 * of voiceSession.svelte.ts so the sequencing and the unload delivery can be unit-tested.
 *
 * Two jobs:
 *  1. NOTES IN: fetch the binding's notes (GET /api/memory) in parallel with minting/connecting,
 *     then, once the realtime session is ready but BEFORE it is exposed to the rest of the app,
 *     add them as a system item and wait for the provider's confirmation (createMemoryInjector).
 *  2. TRANSCRIPT OUT: build capped flush bodies and deliver them, even while the page unloads
 *     (buildFlushBody, postMemoryFlush).
 */
import type { RealtimeClient } from '#lib/providers/types.ts';
import type { TranscriptTurn } from './transcriptLog';

export const MEMORY_READ_URL = '/api/memory';
export const MEMORY_FLUSH_URL = '/api/memory-review';
/** `code` of the 429 the server answers when the binding's daily update budget is spent. */
export const MEMORY_DAILY_CAP_CODE = 'memory_daily_cap';
/** Hard cap of one flush body, in UTF-8 bytes (a keepalive/beacon request may carry ~64 KB). */
export const MEMORY_FLUSH_MAX_BYTES = 28_000;
/**
 * Cap of the body of a Hermes-review request (voice sessions WITH a Hermes backend). The
 * server refuses anything over 256 KB (MAX_REVIEW_BODY_BYTES); stay clear of it.
 */
export const HERMES_REVIEW_MAX_BODY_BYTES = 240_000;
/** `approxBytes()` of the live log above which a flush is sent early. */
export const MEMORY_SIZE_FLUSH_BYTES = 24_000;
/** No activity for this long -> flush (a tablet left open with the screen on never hides). */
export const MEMORY_IDLE_FLUSH_MS = 5 * 60_000;
/** How long a connect waits for the notes fetch before going on without a fresh copy. */
export const MEMORY_FETCH_WAIT_MS = 2_500;
/** How long the (non-blocking) notes item may stay unconfirmed before its promise settles. */
export const MEMORY_ITEM_WAIT_MS = 5_000;

/** The user's calendar date, `YYYY-MM-DD`, in the browser's time zone. */
export function localDateString(now: Date = new Date()): string {
	const p = (n: number) => String(n).padStart(2, '0');
	return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

export function utf8Bytes(text: string): number {
	return new TextEncoder().encode(text).length;
}

/**
 * The JSON body of one flush, with the oldest turns dropped until it fits `maxBytes` of UTF-8.
 * `kept` are the turns that made it into the body; `null` when nothing fits at all.
 */
export function buildFlushBody(
	sessionId: string,
	turns: TranscriptTurn[],
	localDate: string,
	maxBytes: number = MEMORY_FLUSH_MAX_BYTES
): { body: string; kept: TranscriptTurn[] } | null {
	let from = 0;
	while (from < turns.length) {
		const kept = turns.slice(from);
		const body = JSON.stringify({ session_id: sessionId, transcript: kept, local_date: localDate });
		if (utf8Bytes(body) <= maxBytes) return { body, kept };
		from += 1;
	}
	return null;
}

export type FlushResult = 'sent' | 'retry' | 'failed';

export type FlushDeps = {
	fetch?: typeof fetch;
	sendBeacon?: (url: string, data: Blob) => boolean;
};

/**
 * Delivers a flush body. A `final` flush (the page is going away: pagehide, destroy) uses
 * `sendBeacon` with a `text/plain` Blob first — Chromium refuses a JSON-typed beacon — and a
 * keepalive fetch only when the beacon is refused; the server reads the body as text either
 * way. Anything else is a normal keepalive fetch: `'retry'` means the caller should put the
 * turns back (429/503, network error), `'failed'` that retrying is pointless.
 */
export async function postMemoryFlush(
	body: string,
	final: boolean,
	deps: FlushDeps = {}
): Promise<FlushResult> {
	const doFetch = deps.fetch ?? (typeof fetch === 'function' ? fetch : undefined);
	const beacon =
		deps.sendBeacon ??
		(typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function'
			? (url: string, data: Blob) => navigator.sendBeacon(url, data)
			: undefined);

	if (final && beacon) {
		try {
			if (beacon(MEMORY_FLUSH_URL, new Blob([body], { type: 'text/plain;charset=UTF-8' }))) {
				return 'sent';
			}
		} catch {
			/* fall through to fetch */
		}
	}
	if (!doFetch) return 'failed';
	try {
		const res = await doFetch(MEMORY_FLUSH_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			credentials: 'same-origin',
			keepalive: true,
			body
		});
		if (res.ok) return 'sent';
		if (res.status === 429) {
			// The per-day cap will not clear by retrying; the short per-minute bucket will.
			const json = (await res.json().catch(() => null)) as { code?: unknown } | null;
			return json?.code === MEMORY_DAILY_CAP_CODE ? 'failed' : 'retry';
		}
		return res.status === 503 ? 'retry' : 'failed';
	} catch {
		return 'retry';
	}
}

/** The notes text, `''` for an empty file, or null on any failure (never rejects). */
export async function fetchMemory(
	localDate: string,
	fetchFn: typeof fetch | undefined = typeof fetch === 'function' ? fetch : undefined
): Promise<string | null> {
	if (!fetchFn) return null;
	try {
		const res = await fetchFn(`${MEMORY_READ_URL}?d=${encodeURIComponent(localDate)}`, {
			credentials: 'same-origin',
			cache: 'no-store'
		});
		if (!res.ok) return null;
		const json = (await res.json().catch(() => null)) as { ok?: boolean; memory?: unknown } | null;
		return json && json.ok === true && typeof json.memory === 'string' ? json.memory : null;
	} catch {
		return null;
	}
}

export type MemoryInjectorOptions = {
	/** Builds the system item text from the notes (instructions.ts `buildMemoryContextText`). */
	build: (memory: string) => string;
	localDate?: () => string;
	fetchFn?: typeof fetch;
	fetchWaitMs?: number;
	itemWaitMs?: number;
};

export type InjectOutcome = 'sent' | 'skipped';

/**
 * Per-page notes injector. `start()` begins the fetch (call it first thing in a connect);
 * `inject(rt, pending, isAlive)` is awaited by the connect only for the (bounded) fetch and the
 * synchronous WebSocket send — NOT for the provider's confirmation. The socket is ordered, so
 * the notes item still precedes any `response.create` sent on that session once the connect
 * exposes the client right after.
 *
 * - A fetch that is late or failed falls back to the last notes seen; with nothing cached
 *   nothing is sent (a silent miss beats claiming "no notes yet" when there are some).
 * - Confirmation or refusal is handled asynchronously, for the breaker only: a refused item
 *   (reported by `trip()` from the client's `onSystemRejected`, or an `'error'` result) stops
 *   every further attempt for the page lifetime.
 */
export function createMemoryInjector(opts: MemoryInjectorOptions) {
	const localDate = opts.localDate ?? localDateString;
	const fetchWaitMs = opts.fetchWaitMs ?? MEMORY_FETCH_WAIT_MS;
	const itemWaitMs = opts.itemWaitMs ?? MEMORY_ITEM_WAIT_MS;
	let lastMemory: string | null = null;
	let broken = false;

	function start(): Promise<string | null> {
		return fetchMemory(localDate(), opts.fetchFn);
	}

	/** The provider refused a notes item: never send another on this page. */
	function trip() {
		broken = true;
	}

	async function inject(
		rt: RealtimeClient,
		pending: Promise<string | null> | null,
		isAlive: () => boolean = () => true
	): Promise<InjectOutcome> {
		if (broken || !rt.sendSystemContext) return 'skipped';
		let timer: ReturnType<typeof setTimeout> | undefined;
		const fresh = pending
			? await Promise.race([
					pending,
					new Promise<null>((resolve) => {
						timer = setTimeout(() => resolve(null), fetchWaitMs);
					})
				])
			: null;
		if (timer !== undefined) clearTimeout(timer);
		if (typeof fresh === 'string') lastMemory = fresh;
		if (lastMemory === null || !isAlive() || !rt.open) return 'skipped';
		// Sent synchronously by the call itself; the promise only reports confirmation later.
		void rt.sendSystemContext(opts.build(lastMemory), itemWaitMs).then(
			(result) => {
				if (result === 'error') trip();
			},
			() => {}
		);
		return 'sent';
	}

	return {
		start,
		inject,
		trip,
		get broken() {
			return broken;
		},
		get lastMemory() {
			return lastMemory;
		}
	};
}

export type MemoryInjector = ReturnType<typeof createMemoryInjector>;
