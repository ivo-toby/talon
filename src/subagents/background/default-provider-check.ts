import type { ProviderRegistry } from '../../providers/provider-registry.js';

interface WarnLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * Logs a warning when `backgroundAgent.defaultProvider` is not an enabled
 * background provider. The default changed from `claude-code` to
 * `openai-compatible`, so an older config can point at a provider it never
 * enabled. Spawns without an explicit or persona provider then fail. The
 * daemon still starts. Returns true when it warned.
 */
export function warnIfDefaultBackgroundProviderDisabled(
  backgroundAgent: { enabled: boolean; defaultProvider: string },
  registry: Pick<ProviderRegistry, 'hasProvider' | 'listEnabled'>,
  logger: WarnLogger,
): boolean {
  if (!backgroundAgent.enabled || registry.hasProvider(backgroundAgent.defaultProvider)) {
    return false;
  }
  logger.warn(
    {
      defaultProvider: backgroundAgent.defaultProvider,
      enabledProviders: registry.listEnabled(),
    },
    'backgroundAgent.defaultProvider is not enabled under backgroundAgent.providers; ' +
      'background spawns without a provider will fail. Enable it there, or set ' +
      'backgroundAgent.defaultProvider to an enabled provider',
  );
  return true;
}
