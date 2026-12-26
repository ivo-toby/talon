/**
 * Terminal `--persona` selection.
 *
 * A requested persona becomes a thread-scoped `runtime` binding for
 * (channel, clientId), created before `auth_ok` so the first message
 * already routes to it. Rules:
 * - unknown or not currently loaded persona: refuse, create nothing;
 * - existing `config` binding for another persona: refuse (YAML wins);
 * - existing `runtime` binding for another persona: refuse (the thread
 *   already holds that persona's history/memory);
 * - pre-existing thread with messages, routed via the channel default:
 *   refuse when the request is for a different persona (no inheriting
 *   another persona's history/session);
 * - same persona, or fresh thread: confirm / create.
 * The binding persists, so reconnecting without `--persona` keeps it.
 */

import { v4 as uuidv4 } from 'uuid';
import type pino from 'pino';
import { ok, err, type Result } from 'neverthrow';
import type { PersonaRepository } from '../../../core/database/repositories/persona-repository.js';
import type { BindingRepository } from '../../../core/database/repositories/binding-repository.js';
import type { ThreadRepository } from '../../../core/database/repositories/thread-repository.js';
import type { MessageRepository } from '../../../core/database/repositories/message-repository.js';
import type { RunRepository } from '../../../core/database/repositories/run-repository.js';
import type { AuditLogger } from '../../../core/logging/audit-logger.js';
import type { TerminalPersonaResolver } from './terminal-types.js';

export interface TerminalPersonaSelectionDeps {
  readonly channelId: string;
  readonly personaRepo: Pick<PersonaRepository, 'findByName'>;
  readonly bindingRepo: Pick<
    BindingRepository,
    'findByChannelAndThread' | 'findDefaultForChannel' | 'insert'
  >;
  readonly threadRepo: Pick<ThreadRepository, 'findByExternalId' | 'insert'>;
  readonly messageRepo?: Pick<MessageRepository, 'findByThread'>;
  readonly runRepo?: Pick<RunRepository, 'findByThread'>;
  /** When provided, the persona must be currently loaded, not just in the DB. */
  readonly isPersonaLoaded?: (name: string) => boolean;
  readonly logger: pino.Logger;
  readonly auditLogger?: Pick<AuditLogger, 'logTerminalPersonaSelection'>;
}

export function createTerminalPersonaResolver(
  deps: TerminalPersonaSelectionDeps,
): TerminalPersonaResolver {
  const {
    channelId,
    personaRepo,
    bindingRepo,
    threadRepo,
    messageRepo,
    runRepo,
    isPersonaLoaded,
    logger,
    auditLogger,
  } = deps;

  return (clientId, persona): Result<string, string> => {
    const personaResult = personaRepo.findByName(persona);
    if (personaResult.isErr() || personaResult.value === null) {
      return err(
        personaResult.isErr()
          ? `could not look up persona "${persona}"`
          : `unknown persona "${persona}"`,
      );
    }
    if (isPersonaLoaded && !isPersonaLoaded(persona)) {
      return err(`persona "${persona}" is not currently loaded (removed from config?)`);
    }
    const personaId = personaResult.value.id;

    const threadResult = threadRepo.findByExternalId(channelId, clientId);
    if (threadResult.isErr()) {
      return err(`could not look up thread for client "${clientId}"`);
    }
    const preExisting = threadResult.value !== null;
    // Defer the thread insert until the binding checks pass.
    const threadId = threadResult.value?.id ?? uuidv4();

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

    if (preExisting && runRepo) {
      const runs = runRepo.findByThread(threadId);
      if (runs.isErr()) {
        return err(`could not check runs for client "${clientId}"`);
      }
      if (runs.value.some((run) => run.persona_id !== personaId)) {
        return err(
          `client "${clientId}" already has runs from another persona; ` +
            `use a different --client-id to talk to "${persona}"`,
        );
      }
    } else if (preExisting && messageRepo) {
      const defaultResult = bindingRepo.findDefaultForChannel(channelId);
      if (defaultResult.isErr()) {
        return err(`could not look up channel default for client "${clientId}"`);
      }
      const isDefault = defaultResult.value?.persona_id === personaId;
      if (!isDefault) {
        const history = messageRepo.findByThread(threadId, 1, 0);
        if (history.isErr()) {
          return err(`could not check history for client "${clientId}"`);
        }
        if (history.value.length > 0) {
          return err(
            `client "${clientId}" already has a conversation with another persona; ` +
              `use a different --client-id to talk to "${persona}"`,
          );
        }
      }
    }

    if (!preExisting) {
      const inserted = threadRepo.insert({
        id: threadId,
        channel_id: channelId,
        external_id: clientId,
        metadata: '{}',
      });
      if (inserted.isErr()) {
        return err(`could not create thread for client "${clientId}"`);
      }
    }

    const inserted = bindingRepo.insert({
      id: uuidv4(),
      channel_id: channelId,
      thread_id: threadId,
      persona_id: personaId,
      is_default: 0,
      source: 'runtime',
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
