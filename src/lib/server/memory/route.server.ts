/**
 * Request handlers of the voice-only local memory, kept out of the route files so the
 * Hermes review route (`routes/api/memory-review`) stays byte-identical for Hermes-on bindings.
 *
 * - `handleLocalMemoryFlush`: POST /api/memory-review for a binding WITHOUT a Hermes backend.
 *   Write-only and fire-and-forget: it validates, dedupes, queues and answers 202; the model's
 *   text never reaches the caller.
 * - `handleMemoryRead`: GET /api/memory. Returns the binding's own memory text to its own
 *   browser (it is injected into the realtime session as a system item). This document DOES
 *   have a read path, on purpose — the notes are the user's own data and the browser must hold
 *   them to give them to the realtime model.
 */
import { json, type RequestEvent } from '@sveltejs/kit';
import { requireVoiceKey } from '#lib/server/auth.ts';
import type { Binding } from '#lib/server/bindings.server.ts';
import {
	rememberReview,
	sanitizeTranscriptTurns,
	seenRecently,
	transcriptFingerprint
} from '#lib/server/memoryReview.server.ts';
import {
	enforceRateLimit,
	isRateLimited,
	RATE,
	takeRateLimit
} from '#lib/server/rateLimit.server.ts';
import { enqueueCondense } from './condense.server';
import { clampLocalDate, pruneExpired } from './spec.js';
import { localMemoryEnabled, readMemory } from './store.server';

/** The memory path keeps more of the assistant's side than the Hermes review does, for context. */
const ASSISTANT_LIMITS = { assistantTurnChars: 600, assistantTotalChars: 8_000 } as const;

function dailyCapResponse(key: string, limit: number, windowMs: number): Response {
	// Over the limit, so this does not consume; it only reports how long until the window ends.
	const r = takeRateLimit(key, limit, windowMs);
	const retryAfter = r.ok ? 3600 : r.retryAfterSec;
	return json(
		{ ok: false, code: 'memory_daily_cap' },
		{ status: 429, headers: { 'Retry-After': String(retryAfter) } }
	);
}

export async function handleLocalMemoryFlush(
	event: RequestEvent,
	binding: Binding,
	body: unknown
): Promise<Response> {
	if (!localMemoryEnabled(binding)) {
		// OpenAI provider or no usable key: same shape as a missing route.
		return json({ ok: false, code: 'memory_unavailable' }, { status: 404 });
	}
	const raw =
		body && typeof body === 'object'
			? (body as Record<string, unknown>)
			: ({} as Record<string, unknown>);
	const turns = sanitizeTranscriptTurns(raw.transcript, ASSISTANT_LIMITS);
	if (!turns) return json({ ok: false, code: 'transcript_unusable' }, { status: 400 });

	// Replay dedupe first: an identical transcript is acknowledged without spending budget.
	const fingerprint = transcriptFingerprint(turns);
	if (seenRecently(binding.id, fingerprint, Date.now())) {
		return json({ ok: true }, { status: 202 });
	}
	// Daily budget: checked BEFORE queueing, but only CHARGED once the chunk is actually queued
	// (a busy 503 must not burn the budget). The cap answers a distinct 429 code so the client
	// does not requeue a flush that can only fail again.
	const dailyKey = `memoryCondenseDaily:b:${binding.id}`;
	const { limit, windowMs } = RATE.memoryCondenseDaily;
	if (isRateLimited(dailyKey, limit)) return dailyCapResponse(dailyKey, limit, windowMs);
	const today = clampLocalDate(raw.local_date);
	if (enqueueCondense(binding.id, turns, today, event.locals.locale) === 'busy') {
		return json({ ok: false, code: 'memory_busy' }, { status: 503 });
	}
	takeRateLimit(dailyKey, limit, windowMs);
	rememberReview(binding.id, fingerprint, Date.now());
	return json({ ok: true }, { status: 202 });
}

export async function handleMemoryRead(event: RequestEvent): Promise<Response> {
	const binding = await requireVoiceKey(event);
	enforceRateLimit(
		event,
		'memoryRead',
		RATE.memoryRead.limit,
		RATE.memoryRead.windowMs,
		binding.id
	);
	if (!localMemoryEnabled(binding)) {
		return json({ ok: false, code: 'memory_disabled' }, { status: 404 });
	}
	const today = clampLocalDate(event.url.searchParams.get('d'));
	const memory = pruneExpired(await readMemory(binding.id), today);
	return json({ ok: true, memory }, { headers: { 'cache-control': 'private, no-store' } });
}
