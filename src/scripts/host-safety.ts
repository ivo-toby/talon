/**
 * Host-safety checks for the script runtime. Scripts run in containers that the
 * daemon starts through the Docker socket, and access to a rootful Docker socket
 * is root on the host. A persona with a host shell (`nativeTools: true`) can use
 * that socket. Talon warns at start. It does not refuse to start.
 */

import { personaAllowsNativeTools } from '../personas/persona-native-tools.js';

/** What the rootless check found out about the Docker daemon of the scripts runtime. */
export type ScriptDockerMode = 'rootless' | 'rootful' | 'unknown';

export const NATIVE_TOOLS_WITH_SCRIPTS_PREFIX =
  'scripts are enabled and these personas have nativeTools: true: ';

export const NATIVE_TOOLS_WITH_SCRIPTS_MESSAGE =
  'A host shell can use the Docker socket of the scripts runtime, and a rootful Docker socket is root on the host. Use a dedicated VM or rootless Docker, or set nativeTools: false';

export const NATIVE_TOOLS_WITH_ROOTLESS_SCRIPTS_MESSAGE =
  'A host shell can use the rootless Docker socket of the scripts runtime and start containers with the rights of the user that runs Docker. Use a dedicated VM, or set nativeTools: false';

export interface NativeToolsWithScriptsWarning {
  message: string;
  personas: string[];
  dockerSocket: string;
}

/**
 * The warning to log when scripts are enabled and a persona has
 * `nativeTools: true`, or `null` when there is nothing to warn about. The text
 * names root only when the daemon is not known to be rootless. Pure.
 */
export function nativeToolsWithScriptsWarning(
  config: {
    scripts?: { enabled?: boolean; dockerSocket: string };
    personas: ReadonlyArray<{ name: string; nativeTools?: boolean }>;
  },
  dockerMode: ScriptDockerMode = 'unknown',
): NativeToolsWithScriptsWarning | null {
  if (config.scripts?.enabled !== true) return null;
  const personas = config.personas.filter((p) => personaAllowsNativeTools(p)).map((p) => p.name);
  if (personas.length === 0) return null;
  return {
    message: `${NATIVE_TOOLS_WITH_SCRIPTS_PREFIX}${personas.join(', ')}. ${
      dockerMode === 'rootless'
        ? NATIVE_TOOLS_WITH_ROOTLESS_SCRIPTS_MESSAGE
        : NATIVE_TOOLS_WITH_SCRIPTS_MESSAGE
    }`,
    personas,
    dockerSocket: config.scripts.dockerSocket,
  };
}
