/**
 * Per-channel text rules for script chat output: the size of one message and
 * how a block of code is written so the channel shows it as code.
 *
 * Pure module. No I/O, no channel connectors.
 */

export interface ChannelTextRules {
  /** Largest message the channel accepts, kept below the platform limit. */
  maxChars: number;
  /** Format `text` as a code block headed by `fileName`. */
  codeBlock(fileName: string, text: string): string;
}

const ZERO_WIDTH_SPACE = '​';

/** Put a zero-width space after every backtick pair that another backtick follows, so no run of any length keeps three in a row. */
function breakFences(text: string): string {
  return text.replace(/``(?=`)/g, '``' + ZERO_WIDTH_SPACE);
}

/**
 * Telegram.
 *
 * `TelegramConnector` sends MarkdownV2, and `markdownToTelegram` copies a
 * fenced block verbatim: it matches "```lang\n...\n```" and appends the body
 * without escaping, but it only recognises a closing fence at the start of a
 * line. Telegram itself rejects a code entity that contains an unescaped
 * backtick or backslash. So we escape those two characters here, in the body,
 * and the connector passes the finished block through unchanged (covered by a
 * test against `markdownToTelegram`). No raw-send marker is needed.
 * A backtick fence at line start is escaped as well, so the connector's fence
 * matcher cannot end the block early.
 */
function telegramCodeBlock(fileName: string, text: string): string {
  const body = `${fileName}\n${text}`.replace(/[\\`]/g, '\\$&');
  return '```\n' + body + '\n```';
}

function markdownCodeBlock(fileName: string, text: string): string {
  return '```\n' + breakFences(`${fileName}\n${text}`) + '\n```';
}

function indentedCodeBlock(fileName: string, text: string): string {
  const indented = text
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');
  return `${fileName}\n${indented}`;
}

const TELEGRAM: ChannelTextRules = { maxChars: 3900, codeBlock: telegramCodeBlock };
const WHATSAPP: ChannelTextRules = { maxChars: 3900, codeBlock: markdownCodeBlock };
const PLAIN: ChannelTextRules = { maxChars: 100_000, codeBlock: indentedCodeBlock };

const RULES: Record<string, ChannelTextRules> = {
  telegram: TELEGRAM,
  discord: { maxChars: 1900, codeBlock: markdownCodeBlock },
  slack: { maxChars: 2900, codeBlock: markdownCodeBlock },
  // The connector `type` strings, as the channel registry reports them.
  whatsapp: WHATSAPP,
  whatsappBusiness: WHATSAPP,
  whatsappBaileys: WHATSAPP,
  email: PLAIN,
  terminal: PLAIN,
};

const UNKNOWN: ChannelTextRules = { maxChars: 1900, codeBlock: markdownCodeBlock };

export function rulesFor(channelType: string | undefined): ChannelTextRules {
  return (
    (channelType !== undefined && Object.hasOwn(RULES, channelType)
      ? RULES[channelType]
      : undefined) ?? UNKNOWN
  );
}

/** Room kept in every message for the "(i/n)\n" label. */
const LABEL_RESERVE = 12;

type Format = (header: string, body: string) => string;

function hardSplit(text: string, size: number): string[] {
  const step = Math.max(1, size);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += step) out.push(text.slice(i, i + step));
  return out;
}

/**
 * Split one block at line ends. The first line (the file header) is repeated
 * in every part, and each part is passed through `format` before its size is
 * measured. A single line too long for a part is cut as a last resort, so the
 * size limit always holds.
 */
function splitBlock(block: string, limit: number, format: Format): string[] {
  const [header, ...rest] = block.split('\n');
  // Escaping can double a character, so cut long lines at half the free room.
  const room = Math.floor((limit - format(header, '').length) / 2);
  const parts: string[] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (current.length > 0) parts.push(format(header, current.join('\n')));
    current = [];
  };
  for (const line of rest) {
    for (const piece of format(header, line).length <= limit ? [line] : hardSplit(line, room)) {
      if (current.length > 0 && format(header, [...current, piece].join('\n')).length > limit)
        flush();
      current.push(piece);
    }
  }
  flush();
  return parts.length > 0 ? parts : [format(header, '')];
}

/**
 * Pack blocks into messages of at most `maxChars`, at most `maxMessages` of
 * them. With more than one message each starts with "(i/n)". `truncated` is
 * true when blocks were left out because of `maxMessages`.
 *
 * A block is "header\nbody". With `format`, every part (a whole block, or a
 * piece of a split one, header repeated) is formatted before it is packed and
 * measured, so fences and escaping count toward the limit. Without it, parts
 * are used as they are.
 */
export function chunkBlocks(
  blocks: string[],
  maxChars: number,
  maxMessages: number,
  format?: Format,
): { messages: string[]; truncated: boolean } {
  const limit = maxChars - LABEL_RESERVE;
  const fmt: Format = format ?? ((h, b): string => (b === '' ? h : `${h}\n${b}`));
  const packed: string[] = [];
  let current = '';
  for (const block of blocks) {
    const nl = block.indexOf('\n');
    const whole = nl < 0 ? fmt(block, '') : fmt(block.slice(0, nl), block.slice(nl + 1));
    for (const piece of whole.length > limit ? splitBlock(block, limit, fmt) : [whole]) {
      if (current !== '' && current.length + 2 + piece.length <= limit) {
        current += `\n\n${piece}`;
      } else {
        if (current !== '') packed.push(current);
        current = piece;
      }
    }
  }
  if (current !== '') packed.push(current);

  const truncated = packed.length > maxMessages;
  const kept = packed.slice(0, maxMessages);
  if (kept.length === 1 && !truncated) return { messages: kept, truncated };
  const n = kept.length;
  return { messages: kept.map((m, i) => `(${i + 1}/${n})\n${m}`), truncated };
}
