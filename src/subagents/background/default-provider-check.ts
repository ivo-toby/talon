import type { ProviderRegistry } from '../../providers/provider-registry.js';

interface WarnLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * Logs a warning when `backgroundAgent.defaultProvider` is not an enabled
 * background provider. A default that the config does not set resolves to an
 * enabled provider (`openai-compatible` if enabled, else `claude-code`), so
 * this fires only for an explicit default that is not enabled. Spawns without
 * an explicit or persona provider then use the first enabled provider. Built-in profiles fail unless that provider enforces
 * allowedTools. The daemon still starts. Returns true when it warned.
 */
export function warnIfDefaultBackgroundProviderDisabled(
  backgroundAgent: { enabled: boolean; defaultProvider: string },
  registry: Pick<ProviderRegistry, 'hasProvider' | 'listEnabled'>,
  logger: WarnLogger,
): boolean {
  if (!backgroundAgent.enabled || registry.hasProvider(backgroundAgent.defaultProvider)) {
    return false;
  }
  const enabledProviders = registry.listEnabled();
  const fallbackProvider = enabledProviders[0];
  logger.warn(
    {
      defaultProvider: backgroundAgent.defaultProvider,
      enabledProviders,
      fallbackProvider,
    },
    'backgroundAgent.defaultProvider is not enabled under backgroundAgent.providers; ' +
      `background spawns without a provider use the first enabled provider (${fallbackProvider ?? 'none'}), ` +
      'and built-in profiles fail unless it enforces allowedTools. Enable the default provider ' +
      'there, or set backgroundAgent.defaultProvider to an enabled provider (or remove it to use the automatic default)',
  );
  return true;
}
