import type { RequestHandler } from '@sveltejs/kit';
import { handleMemoryRead } from '#lib/server/memory/route.server.ts';

/**
 * GET /api/memory — the voice-only binding's own cross-session notes, for injection into its
 * realtime session. Cookie-authenticated; 404 `memory_disabled` unless local memory is on for
 * the binding (flag, no Hermes, xAI provider, usable key). `no-store`.
 * See memory/route.server.ts.
 */
export const GET: RequestHandler = (event) => handleMemoryRead(event);
