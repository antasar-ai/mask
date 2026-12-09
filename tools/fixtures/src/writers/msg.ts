import type { MailSpec } from './types.ts';

/** Writes an Outlook .msg file (CFB, Unicode properties, recipients, attachments, LZFu RTF body). Owned by the mail work stream. */
export function writeMsg(_spec: MailSpec): Uint8Array {
  throw new Error('writeMsg: not implemented yet');
}
