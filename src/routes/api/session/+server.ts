import { error, json, type RequestHandler } from '@sveltejs/kit';
import { resolveSessionConfig } from '#lib/providers/active.server.ts';
import { requireVoiceKey } from '#lib/server/auth.ts';
import { bindingXaiKey, personaFromBinding } from '#lib/server/bindings.server.ts';
import { assertSameOrigin } from '#lib/server/origin.server.ts';
import { enforceRateLimit, RATE } from '#lib/server/rateLimit.server.ts';
import { mintRealtimeClientSecret as mintOpenAI } from '#lib/server/openai.ts';
import { mintRealtimeClientSecret as mintXai } from '#lib/server/xai.ts';

export const POST: RequestHandler = async (event) => {
	assertSameOrigin(event);
	const body = await event.request.json().catch(() => ({}));
	const binding = await requireVoiceKey(event, body);
	enforceRateLimit(event, 'mint', RATE.mint.limit, RATE.mint.windowMs, binding.id);

	const config = resolveSessionConfig(personaFromBinding(binding));
	// A binding's own xAI key is used exclusively (never falls back to the shared key, so
	// billing cannot silently move). A malformed stored key, or an own key under a process
	// running the OpenAI provider, fails the session instead of guessing. Never log the key.
	const xk = bindingXaiKey(binding);
	if (xk.kind === 'invalid') error(500, 'Session mint unavailable');
	if (xk.kind === 'own' && config.provider !== 'xai') error(500, 'Session mint unavailable');
	const token =
		config.provider === 'openai'
			? await mintOpenAI({ model: config.model })
			: await mintXai(xk.kind === 'own' ? { apiKey: xk.key } : undefined);

	return json({
		value: token.value,
		expires_at: token.expires_at,
		provider: config.provider,
		model: config.model,
		voice: config.voice
	});
};
