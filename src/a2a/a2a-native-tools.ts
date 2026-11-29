/**
 * Native-tool restriction across A2A delegation.
 *
 * A persona with `nativeTools: false` must not regain a host shell by
 * delegating through `persona_send`: A2A runs execute under the target
 * persona's own config, so without this check an injected "ask the other
 * persona to run …" would reach that persona's native tools. Every task row
 * records its `source_persona` and `parent_task_id`, so the restriction is
 * derived from the delegation chain instead of being stored separately: a run
 * for task T is restricted when any persona that delegated along T's chain
 * opted out. The walk fails closed — an unreadable task or an unknown persona
 * restricts the run.
 */

import type { Result } from '../core/types/result.js';
import type { A2ATaskRow } from './a2a-types.js';

/** Upper bound on the chain walk; well above `a2a.maxHops` (max 32). */
const MAX_CHAIN_LENGTH = 64;

export interface A2ANativeToolsDeps {
  findTask: (
    taskId: string,
  ) => Result<Pick<A2ATaskRow, 'source_persona' | 'parent_task_id'> | null, unknown>;
  /** Persona's `nativeTools` setting, or undefined when the persona cannot be loaded. */
  personaNativeTools: (personaName: string) => boolean | undefined;
}

/**
 * True when native shell and filesystem tools must be disabled for a run of
 * A2A task `taskId` because some persona up its delegation chain opted out.
 */
export function a2aChainDisablesNativeTools(taskId: string, deps: A2ANativeToolsDeps): boolean {
  let cursor: string | null = taskId;
  const seen = new Set<string>();
  while (cursor !== null) {
    if (seen.has(cursor) || seen.size >= MAX_CHAIN_LENGTH) return true;
    seen.add(cursor);
    const task = deps.findTask(cursor);
    if (task.isErr() || task.value === null) return true;
    if (deps.personaNativeTools(task.value.source_persona) !== true) return true;
    cursor = task.value.parent_task_id;
  }
  return false;
}
