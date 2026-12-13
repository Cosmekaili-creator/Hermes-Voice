/** Server facade — deep-imports mint (never via client-safe barrels). */
export { mintRealtimeClientSecret, probeMint } from '#lib/providers/xai/mint.server.ts';
export type { EphemeralClientSecret } from '#lib/providers/types.ts';
export type { MintProbeCode, MintProbeResult } from '#lib/providers/xai/mint.server.ts';
