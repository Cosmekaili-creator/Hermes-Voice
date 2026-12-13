import { json, type RequestHandler } from '@sveltejs/kit';
import { assertSameOrigin } from '#lib/server/origin.server.ts';
import { enforceRateLimit, RATE } from '#lib/server/rateLimit.server.ts';
import { requireSetupOrOwner } from '#lib/server/setupMode.server.ts';
import { probeHermes } from '#lib/server/setupProbes.server.ts';

function strField(body: unknown, key: string): string | null {
	if (!body || typeof body !== 'object') return null;
	const v = (body as Record<string, unknown>)[key];
	return typeof v === 'string' ? v : null;
}

export const POST: RequestHandler = async (event) => {
	assertSameOrigin(event);
	enforceRateLimit(event, 'setupProbe', RATE.setupProbe.limit, RATE.setupProbe.windowMs);

	const body = await event.request.json().catch(() => ({}));
	await requireSetupOrOwner(event, body);

	const result = await probeHermes({
		hermesApiBase: strField(body, 'hermesApiBase'),
		hermesApiKey: strField(body, 'hermesApiKey')
	});

	if (!result.ok) {
		return json({ ok: false, code: result.code });
	}
	return json({ ok: true });
};
