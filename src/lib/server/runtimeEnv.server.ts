/**
 * `process.env` is the only source of server settings (SvelteKit 3 has no `$env/dynamic/private`
 * snapshot here). `applyEnvUpdatesInProcess()` (envFile.server.ts) mutates `process.env` directly so
 * in-app saves can hot-apply without a restart. Use this helper for any key that can change via an
 * in-app save (provider, API keys, Hermes connection, voice ids).
 */
export function readEnvTrimmed(key: string): string | null {
	const fromProcess = process.env[key]?.trim();
	return fromProcess || null;
}
