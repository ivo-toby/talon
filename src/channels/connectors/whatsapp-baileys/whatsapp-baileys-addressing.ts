/**
 * WhatsApp Web (Baileys) group addressing.
 *
 * Decides whether a group message addresses Talon, mirroring the Telegram
 * connector: a native @mention of Talon's account, a leading trigger word, or
 * a quoted reply to a message from Talon's account. With `requireMention`
 * false every group message addresses Talon.
 *
 * Pure functions only — no Baileys objects, no I/O.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Bare identifier of a JID: the part before `@`, without a `:device` suffix.
 * `31612345678:5@s.whatsapp.net` and `96490886312027@lid` become
 * `31612345678` and `96490886312027`.
 */
export function bareJid(jid: string): string {
  return jid.replace(/@.*$/, '').replace(/:\d+$/, '');
}

/**
 * JIDs @mentioned in an (unwrapped) inbound message. WhatsApp carries them in
 * `contextInfo.mentionedJid` of whichever content part the message has
 * (`extendedTextMessage`, `imageMessage`, ...).
 */
export function extractMentionedJids(content: Record<string, unknown> | undefined): string[] {
  if (content === undefined) return [];
  for (const part of Object.values(content)) {
    if (!isRecord(part)) continue;
    const contextInfo = part['contextInfo'];
    if (!isRecord(contextInfo)) continue;
    const mentioned = contextInfo['mentionedJid'];
    if (Array.isArray(mentioned)) {
      return mentioned.filter((j): j is string => typeof j === 'string' && j !== '');
    }
  }
  return [];
}

/** Where a trigger word may appear in a message. */
export type TriggerMatch = 'start' | 'anywhere';

/** Case-insensitive whole-word match; also works for words like '@Talon'. */
function wholeWordRegExp(word: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(word)}(?![\\p{L}\\p{N}_])`, 'iu');
}

/**
 * The content to hand to the agent when `text` contains a trigger word, or
 * null when it does not.
 *
 * A trigger word at the start is matched as a case-insensitive prefix and
 * stripped, exactly as before. With `triggerMatch: 'anywhere'` a trigger word
 * elsewhere in the message also matches, as a whole word, and the text is
 * left intact: "thanks Talon, and can you…" reads naturally to the agent,
 * while cutting the word out mid-sentence would mangle it.
 */
export function matchTriggerWord(
  text: string,
  triggerWords: readonly string[],
  triggerMatch: TriggerMatch,
): string | null {
  const lower = text.toLowerCase();
  // Same prefix test as before this option existed (and as on Telegram).
  const leading = triggerWords.find((tw) => lower.startsWith(tw.toLowerCase()));
  if (leading !== undefined) {
    return text.slice(leading.length).trimStart();
  }
  if (triggerMatch === 'anywhere') {
    const found = triggerWords.some((tw) => tw !== '' && wholeWordRegExp(tw).test(text));
    if (found) return text;
  }
  return null;
}

export interface GroupAddressingInput {
  /** Message text or media caption. */
  text: string;
  /** JIDs the message @mentions (see {@link extractMentionedJids}). */
  mentionedJids: readonly string[];
  /** Author JID of the quoted message, when the message is a quoted reply. */
  quotedSenderId?: string;
  /** Bare IDs of Talon's own account: phone number and LID. */
  selfIds: ReadonlySet<string>;
  /** Configured trigger words (case-insensitive). */
  triggerWords: readonly string[];
  /** Where a trigger word may appear; see {@link matchTriggerWord}. */
  triggerMatch: TriggerMatch;
  /** Whether a group message must address Talon. */
  requireMention: boolean;
}

/**
 * The content to hand to the agent when a group message addresses Talon, or
 * null when it does not. The content may be the empty string when the
 * mention or trigger word was the whole text (an image may still proceed).
 *
 * Checked in Telegram's order: an @mention of Talon's account (its `@<id>`
 * token is stripped), a trigger word (see {@link matchTriggerWord}), a quoted
 * reply to a message from Talon's account, then `requireMention: false`.
 */
export function resolveGroupContent(input: GroupAddressingInput): string | null {
  const { text, selfIds } = input;

  const mentionsSelf = input.mentionedJids.some((jid) => selfIds.has(bareJid(jid)));
  if (mentionsSelf) {
    let stripped = text;
    for (const id of selfIds) {
      // WhatsApp renders a mention as "@<id>" in the text; the id is digits,
      // so a following digit means a different (longer) id.
      stripped = stripped.replace(new RegExp(`@${escapeRegExp(id)}(?!\\d)`, 'g'), '');
    }
    return stripped.replace(/[ \t]{2,}/g, ' ').trim();
  }

  const triggered = matchTriggerWord(text, input.triggerWords, input.triggerMatch);
  if (triggered !== null) {
    return triggered;
  }

  if (input.quotedSenderId !== undefined && selfIds.has(bareJid(input.quotedSenderId))) {
    return text;
  }

  if (!input.requireMention) {
    return text;
  }

  return null;
}
