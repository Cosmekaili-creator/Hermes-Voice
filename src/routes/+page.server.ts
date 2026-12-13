import { createHash } from 'node:crypto';
import type { PageServerLoad } from './$types';
import { getActiveProvider, getAsyncTasksEnabled } from '#lib/providers/active.server.ts';
import { approvalsMandatoryFor } from '#lib/server/approvalGate.server.ts';
import { grantSessionCookie, resolveBinding } from '#lib/server/auth.ts';
import { localMemoryEnabled } from '#lib/server/memory/store.server.ts';
import { getSetupMode } from '#lib/server/setupMode.server.ts';

export const load: PageServerLoad = async (event) => {
	const binding = await resolveBinding(event);
	const rawKey = event.url.searchParams.get('k')?.trim();

	// Valid ?k= always unlocks (required for Android/Firefox home-screen shortcuts that
	// keep ?k= in the start URL). Also mint/refresh the HttpOnly session cookie.
	// Do NOT 303-strip ?k= on the server — some PWA/WebView contexts drop the cookie on
	// the redirect follow-up and then land locked on bare `/`.
	if (binding && rawKey) {
		grantSessionCookie(event, binding.voiceKey);
	}

	// Local cross-session memory (voice-only bindings): ONE server-side verdict, shipped as a
	// boolean — the browser never re-derives it from persona/provider/key (docs/CONFIGURATION.md).
	const memoryEnabled = binding ? localMemoryEnabled(binding) : false;

	// All non-secret: `provider`/`setupMode`/`asyncTasksEnabled` are ops-level (not per-user),
	// and setupMode is already exposed unauthenticated via GET /api/setup/status, so this
	// adds no new disclosure. Used by the settings pill/gear (chunk A) and the locked
	// gate's setup-mode-aware guidance. `asyncTasksEnabled` mirrors that same pattern to
	// thread the VOICE_ASYNC_TASKS kill switch to the browser (see Part F).
	return {
		unlocked: binding !== null,
		provider: getActiveProvider(),
		isOwner: binding?.role === 'owner',
		// Server enforces approvals for this binding — the Lounge can't switch them off.
		approvalsMandatory: binding ? approvalsMandatoryFor(binding) : false,
		memoryEnabled,
		setupMode: getSetupMode(),
		asyncTasksEnabled: getAsyncTasksEnabled(),
		// Opaque per-binding id for client-side storage scoping (timeline) — a hash, so the
		// binding id itself never reaches the browser.
		timelineScope: binding
			? createHash('sha256').update(`timeline:${binding.id}`).digest('hex').slice(0, 16)
			: null
	};
};
