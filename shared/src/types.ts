// ─── Email ───────────────────────────────────────────────────────────────────

export interface StoredEmail {
  /** DynamoDB PK: "mailbox#user@domain.com" */
  pk: string;
  /** DynamoDB SK: "ts#<ISO8601>#<messageId>" — sorts chronologically */
  sk: string;
  /** folder-index GSI hash key: "mailbox#<email>#<folder>" */
  mailboxFolder: string;
  threadId: string;
  /** thread-index GSI hash key: "mailbox#<email>#<threadId>" */
  mailboxThread: string;

  messageId: string;
  from: EmailAddress;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  replyTo?: EmailAddress[];
  subject: string;
  /** First ~200 chars of the plain text body, for list previews */
  snippet?: string;
  /** Lowercased from/to/subject/snippet, matched by folder search */
  searchText?: string;
  bodyText?: string;
  bodyHtml?: string;
  /** S3 key of a JSON { bodyText, bodyHtml } object when the bodies are too large for DynamoDB */
  bodyKey?: string;
  inReplyTo?: string;
  references?: string[];
  /** S3 keys for attachments */
  attachments?: Attachment[];
  /** S3 key of the raw .eml, empty for drafts */
  rawKey: string;
  /** Raw message size in bytes */
  size?: number;

  /** When this server received or stored it, ISO8601. Sorts the mailbox. */
  receivedAt: string;
  /** The sender's Date header, ISO8601 */
  sentAt?: string;
  read: boolean;
  starred: boolean;
  labels: string[];
  folder: MailFolder;

  /** For sent mail — SES message ID */
  sesMessageId?: string;
  /** For received mail — the alias address it was delivered through, if any */
  deliveredVia?: string;
}

export interface EmailAddress {
  name?: string;
  address: string;
}

export interface Attachment {
  filename: string;
  contentType: string;
  size: number;
  s3Key: string;
  /** Content-ID without angle brackets, referenced as cid: from the HTML body */
  contentId?: string;
}

export const MAIL_FOLDERS = ["inbox", "archive", "drafts", "sent", "trash", "spam"] as const;
export type MailFolder = (typeof MAIL_FOLDERS)[number];

/** Fields projected into folder-index, which Email/query scans. */
export type EmailSummary = Pick<
  StoredEmail,
  "sk" | "messageId" | "threadId" | "from" | "to" | "cc" | "subject" | "snippet" | "searchText" | "receivedAt" | "read" | "starred" | "labels" | "folder" | "attachments"
>;

// ─── User / Mailbox ───────────────────────────────────────────────────────────

export interface User {
  /** DynamoDB PK: "user#<email>" */
  pk: string;
  /** DynamoDB SK: "profile" */
  sk: string;

  email: string;
  /** bcrypt hash */
  passwordHash: string;
  displayName: string;
  createdAt: string;
  /** Whether this user can manage domain settings */
  isAdmin: boolean;
  textSignature?: string;
  htmlSignature?: string;
  /** Sparse user-index GSI hash key, always "user" */
  entity?: "user";
  /** Unix seconds; access tokens issued before this are rejected by the authorizer */
  tokensValidAfter?: number;
  failedLogins?: number;
  /** Unix seconds */
  lockedUntil?: number;
  /** Live aliases this user owns, changed in the same transaction as each alias write */
  aliasCount?: number;
  /** Unix seconds; set when a delete starts, so nothing new is attached to the user meanwhile */
  deleting?: number;
}

/** User record with sensitive fields omitted — safe to return from API */
export interface UserPublic {
  email: string;
  displayName: string;
  createdAt: string;
  isAdmin: boolean;
  aliasCount?: number;
}

/**
 * An extra address on the domain that delivers to one user's mailbox. Stored
 * twice, always written together in one transaction: a lookup item
 * (pk "alias#<address>", sk "alias") read by ingest and send, and an index
 * item (pk "user#<owner>", sk "alias#<address>") for listing an owner's
 * aliases and serving them as JMAP identities.
 */
export interface Alias {
  pk: string;
  sk: string;

  address: string;
  /** Email of the user the alias delivers to */
  owner: string;
  /** Free-text note, e.g. where the address was given out */
  label?: string;
  /** Disabled aliases drop incoming mail and can't be sent from */
  enabled: boolean;
  createdAt: string;
  /**
   * Set on a deleted alias. Only the lookup item is kept, as a tombstone:
   * mail to it is dropped, and only the same owner can create the name again
   * until an admin releases it.
   */
  deletedAt?: string;
  /** JMAP identity overrides; the owner's display name and signatures apply when unset */
  displayName?: string;
  textSignature?: string;
  htmlSignature?: string;
}

export type AliasPublic = Omit<Alias, "pk" | "sk">;

export interface CreateAliasRequest {
  /** Part before the @. Generated when omitted or blank. */
  localPart?: string;
  label?: string;
  /** Admin only: the user to deliver to. Defaults to the caller. */
  owner?: string;
}

/** What the caller may do when creating aliases. */
export interface AliasSettings {
  /** False when only generated names are allowed for this caller */
  customNames: boolean;
  /** Names refused for this caller, beyond the built-in list (empty for admins) */
  reserved: string[];
  /** 0 means no limit */
  maxPerUser: number;
}

export interface UpdateAliasRequest {
  label?: string;
  enabled?: boolean;
}

export interface Mailbox {
  /** DynamoDB PK: "mailbox#<email>" */
  pk: string;
  /** DynamoDB SK: "config" */
  sk: string;

  address: string;
  /** Owner user email */
  owner: string;
  createdAt: string;
}

// ─── DNS / Setup Wizard ───────────────────────────────────────────────────────

export interface DnsCheckResult {
  domain: string;
  mx: DnsRecord[];
  spf: DnsRecord | null;
  dkim: DkimRecord[];
  dmarc: DnsRecord | null;
  /** MX record for the custom MAIL FROM subdomain (bounces.{domain}) */
  mailFromMx: DnsRecord | null;
  /** SPF record for the custom MAIL FROM subdomain (bounces.{domain}) */
  mailFromSpf: DnsRecord | null;
  /** Records that are missing or incorrect — each is ready to apply as-is */
  issues: DnsRecord[];
  sesVerified: boolean;
}

export interface DnsRecord {
  type: string;
  name: string;
  value: string;
  ttl?: number;
  present: boolean;
  correct: boolean;
}

export interface DkimRecord extends DnsRecord {
  selector: string;
}


// ─── API contracts ────────────────────────────────────────────────────────────

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

export interface AuthTokenPayload {
  sub: string;   // user email
  iat: number;
  exp: number;
  isAdmin: boolean;
}

