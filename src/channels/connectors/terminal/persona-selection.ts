/**
 * Terminal `--persona` selection.
 *
 * A requested persona becomes a thread-scoped `runtime` binding for
 * (channel, clientId), created before `auth_ok` so the first message
 * already routes to it. Rules:
 * - unknown persona: refuse, create nothing;
 * - existing `config` binding for another persona: refuse (YAML wins);
 * - existing `runtime` binding for another persona: refuse (the thread
 *   already holds that persona's history/memory);
 * - same persona, or no binding yet: confirm / create.
 * The binding persists, so reconnecting without `--persona` keeps it.
 */

import { v4 as uuidv4 } from 'uuid';
import type pino from 'pino';
import { ok, err, type Result } from 'neverthrow';
import type { PersonaRepository } from '../../../core/database/repositories/persona-repository.js';
import type { BindingRepository } from '../../../core/database/repositories/binding-repository.js';
import type { ThreadRepository } from '../../../core/database/repositories/thread-repository.js';
import type { AuditLogger } from '../../../core/logging/audit-logger.js';
import type { TerminalPersonaResolver } from './terminal-types.js';

export interface TerminalPersonaSelectionDeps {
  readonly channelId: string;
  readonly personaRepo: Pick<PersonaRepository, 'findByName'>;
  readonly bindingRepo: Pick<BindingRepository, 'findByChannelAndThread' | 'insert'>;
  readonly threadRepo: Pick<ThreadRepository, 'findByExternalId' | 'insert'>;
  readonly logger: pino.Logger;
  readonly auditLogger?: Pick<AuditLogger, 'logTerminalPersonaSelection'>;
}

export function createTerminalPersonaResolver(
  deps: TerminalPersonaSelectionDeps,
): TerminalPersonaResolver {
  const { channelId, personaRepo, bindingRepo, threadRepo, logger, auditLogger } = deps;

  return (clientId, persona): Result<string, string> => {
    const personaResult = personaRepo.findByName(persona);
    if (personaResult.isErr() || personaResult.value === null) {
      return err(personaResult.isErr()
        ? `could not look up persona "${persona}"`
        : `unknown persona "${persona}"`);
    }
    const personaId = personaResult.value.id;

    const threadResult = threadRepo.findByExternalId(channelId, clientId);
    if (threadResult.isErr()) {
      return err(`could not look up thread for client "${clientId}"`);
    }
    let threadId = threadResult.value?.id;
    if (threadId === undefined) {
      const inserted = threadRepo.insert({
        id: uuidv4(), channel_id: channelId, external_id: clientId, metadata: '{}',
      });
      if (inserted.isErr()) {
        return err(`could not create thread for client "${clientId}"`);
      }
      threadId = inserted.value.id;
    }

    const existing = bindingRepo.findByChannelAndThread(channelId, threadId);
    if (existing.isErr()) {
      return err(`could not look up binding for client "${clientId}"`);
    }
    if (existing.value !== null) {
      if (existing.value.persona_id === personaId) {
        return ok(persona);
      }
      if (existing.value.source === 'config') {
        return err(
          `client "${clientId}" is bound to a different persona by config; ` +
          `use a different --client-id to talk to "${persona}"`,
        );
      }
      return err(
        `client "${clientId}" is already bound to another persona; ` +
        `use a different --client-id to talk to "${persona}"`,
      );
    }

    const inserted = bindingRepo.insert({
      id: uuidv4(), channel_id: channelId, thread_id: threadId,
      persona_id: personaId, is_default: 0, source: 'runtime',
    });
    if (inserted.isErr()) {
      return err(`could not bind client "${clientId}" to persona "${persona}"`);
    }

    auditLogger?.logTerminalPersonaSelection({
      threadId,
      personaId,
      action: 'terminal.persona',
      details: { channelId, clientId, persona, source: 'runtime' },
    });
    logger.info({ channelId, clientId, persona }, 'terminal: persona selected for client');
    return ok(persona);
  };
}
