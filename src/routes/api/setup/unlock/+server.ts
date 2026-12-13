import { json, type RequestHandler } from '@sveltejs/kit';
import { assertSameOrigin } from '#lib/server/origin.server.ts';
import { enforceRateLimit, RATE } from '#lib/server/rateLimit.server.ts';
import {
	checkSetupToken,
	getSetupMode,
	grantSetupCookie,
	extractSetupToken
} from '#lib/server/setupMode.server.ts';

export const POST: RequestHandler = async (event) => {
	assertSameOrigin(event);
	enforceRateLimit(event, 'unlock', RATE.unlock.limit, RATE.unlock.windowMs);

	if (getSetupMode() !== 'bootstrap') {
		return json({ ok: false, code: 'setup_locked' }, { status: 403 });
	}

	const body = await event.request.json().catch(() => ({}));
	const token = extractSetupToken(event, body);
	if (!checkSetupToken(event, token)) {
		return json({ ok: false, code: 'invalid_token' }, { status: 403 });
	}

	grantSetupCookie(event);
	return json({ ok: true });
};
