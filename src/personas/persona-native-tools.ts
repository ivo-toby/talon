/**
 * Whether a persona may use provider-native shell and filesystem tools
 * (Claude Bash/Read/Write, Mastra workspace tools, Gemini core tools).
 *
 * Secure by default: only an explicit `nativeTools: true` enables them. The
 * config schema defaults the field to `false`, and anything that is not
 * literally `true` (a hand-built config, a missing field) counts as off, so
 * every caller fails closed.
 */
export function personaAllowsNativeTools(config: { nativeTools?: boolean }): boolean {
  return config.nativeTools === true;
}
