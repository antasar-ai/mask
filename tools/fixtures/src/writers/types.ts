// Shared spec for generated mails. The generator writes each mail as .eml (writers/eml.ts) and .msg (writers/msg.ts).

export interface MailAddress {
  name: string;
  email: string;
}

export interface MailAttachment {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export interface MailSpec {
  from: MailAddress;
  to: MailAddress[];
  cc?: MailAddress[];
  subject: string;
  date: Date;
  bodyText: string;
  /** Optional HTML body; when present the mail is multipart/alternative. */
  bodyHtml?: string;
  attachments?: MailAttachment[];
  messageId?: string;
  inReplyTo?: string;
}
