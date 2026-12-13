import type { Handle } from '@sveltejs/kit/hooks';
import { DEFAULT_PERSONA } from '#lib/persona/types.ts';
import { resolveBinding } from '#lib/server/auth.ts';
import { personaFromBinding } from '#lib/server/bindings.server.ts';
import { LOCALE_COOKIE, resolveRequestLocale } from '#lib/i18n/resolve.ts';

function setSecurityHeaders(response: Response): void {
	response.headers.set('X-Content-Type-Options', 'nosniff');
	// Not `no-referrer`: some browsers then send `Origin: null` on non-GET requests, which
	// assertSameOrigin (origin.server.ts) rejects with 403. `same-origin` sends no Referer
	// cross-site, so `?k=` cannot leak to third parties, and our own server never logs it.
	response.headers.set('Referrer-Policy', 'same-origin');
	response.headers.set('X-Frame-Options', 'DENY');
	// Allow microphone for this app (do not deny microphone=() on the reverse proxy either)
	response.headers.set('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
}

/** Persona is not a secret, but it's interpolated into an HTML attribute — escape it anyway. */
function escapeHtmlAttr(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

export const handle: Handle = async ({ event, resolve }) => {
	event.locals.locale = resolveRequestLocale(
		event.cookies.get(LOCALE_COOKIE),
		event.request.headers.get('accept-language')
	);

	const binding = await resolveBinding(event);
	// Unauthenticated (locked gate) requests get DEFAULT_PERSONA — never leak a bound
	// persona's custom name/address before the voice key gate is passed.
	const persona = binding ? personaFromBinding(binding) : DEFAULT_PERSONA;
	event.locals.principal = binding
		? { id: binding.id, role: binding.role, label: binding.label, persona }
		: null;

	const response = await resolve(event, {
		transformPageChunk: ({ html }) =>
			html
				.replace('%lang%', event.locals.locale)
				.replace('%hvAppName%', escapeHtmlAttr(persona.assistantName))
	});
	setSecurityHeaders(response);
	if (response.status === 429 && event.locals.retryAfterSec) {
		response.headers.set('Retry-After', String(event.locals.retryAfterSec));
	}
	return response;
};
