/**
 * Outbound attachment rules shared by both WhatsApp connectors (Cloud API
 * and Baileys).
 *
 * WhatsApp shows JPEG and PNG inline as image messages (Cloud API limit 5 MB);
 * every other file, and an image over the limit, goes as a document (up to
 * 100 MB). GIF and WebP are sent as documents because WhatsApp treats them
 * as animations and stickers. Document uploads must declare a supported
 * type, so text formats WhatsApp does not list (CSV, Markdown, JSON, …) are
 * declared as `text/plain`; the recipient still gets the original filename.
 */

import type { OutboundAttachment, OutboundAttachmentSupport } from '../../channel-types.js';

/** WhatsApp outbound attachment limits. */
export const WHATSAPP_OUTBOUND_ATTACHMENTS: OutboundAttachmentSupport = {
  maxBytes: 100 * 1024 * 1024,
  maxFiles: 10,
};

/** Largest image the Cloud API accepts as an image message. */
export const WHATSAPP_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Longest caption WhatsApp accepts on media. */
export const WHATSAPP_MAX_CAPTION_LENGTH = 1024;

const INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png']);

/** Document types the Cloud API accepts as-is. */
const DOCUMENT_TYPES: ReadonlySet<string> = new Set([
  'text/plain',
  'application/pdf',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

/** Whether an attachment goes out as an image or a document message. */
export function whatsappMessageType(
  attachment: Pick<OutboundAttachment, 'mimeType' | 'size'>,
  maxImageBytes: number = WHATSAPP_MAX_IMAGE_BYTES,
): 'image' | 'document' {
  return INLINE_IMAGE_TYPES.has(attachment.mimeType) && attachment.size <= maxImageBytes
    ? 'image'
    : 'document';
}

/** The MIME type to declare for a document upload. */
export function whatsappDocumentMime(mimeType: string): string {
  if (DOCUMENT_TYPES.has(mimeType)) return mimeType;
  if (mimeType.startsWith('text/') || mimeType === 'application/json') return 'text/plain';
  return mimeType;
}

/** Caption cut to WhatsApp's limit, or undefined when empty. */
export function whatsappCaption(
  attachment: Pick<OutboundAttachment, 'caption'>,
): string | undefined {
  const caption = attachment.caption?.slice(0, WHATSAPP_MAX_CAPTION_LENGTH);
  return caption !== undefined && caption !== '' ? caption : undefined;
}
