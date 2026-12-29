import { cutWithEllipsis } from "../string/cut-text.ts";
import { parseDateMs } from "./_lib/email-mapping.ts";
import type { MappedRow } from "./mapped-row.ts";

/**
 * One attachment's METADATA — filename, size, mimetype. NEVER the bytes. This is
 * the only attachment shape that ever enters the local index.
 */
export interface ImapAttachmentMeta {
  readonly filename: string | null;
  readonly sizeBytes: number | null;
  readonly mimeType: string | null;
}

/**
 * The header + attachment-metadata + capped-preview view of one IMAP message, as
 * produced by the `imap` MCP connector's read tools. The gateway cannot import
 * the connector package, so this mirrors the JSON view shape.
 *
 * NOTE: there is deliberately NO field for attachment content or a full body —
 * the mapper has nothing to leak even if it tried.
 */
export interface ImapMessageInput {
  readonly uid: number;
  readonly mailbox: string;
  readonly uidValidity: string | null;
  readonly messageId: string | null;
  readonly subject: string | null;
  readonly date: string | number | null;
  readonly from: readonly string[];
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly attachments: readonly ImapAttachmentMeta[];
  readonly preview: string;
}

export interface ImapMappingContext {
  readonly syncedAt: number;
}

export type ImapMappedRow = MappedRow<"imap", "email">;

const TITLE_MAX = 256;
/**
 * Hard cap on the indexed body preview. The connector already caps at ~2000
 * chars; this is a defence-in-depth ceiling in the mapper so a misbehaving
 * connector can never push a large body into the index.
 */
const PREVIEW_MAX = 2000;

const SERVICE = "imap" as const;
const TYPE = "email" as const;

/**
 * Stable external id for a message. Prefers the RFC message-id (stable across
 * mailbox moves); falls back to `<mailbox>:<uidvalidity>:<uid>` (stable while
 * uidvalidity is unchanged). NEVER a random uuid.
 */
export function imapExternalId(input: {
  messageId: string | null;
  mailbox: string;
  uidValidity: string | null;
  uid: number;
}): string {
  const mid = input.messageId?.trim();
  if (mid !== undefined && mid !== "") {
    return mid;
  }
  const uv = input.uidValidity ?? "0";
  return `${input.mailbox}:${uv}:${input.uid}`;
}

/**
 * Pure mapper core shared by the IMAP and ProtonMail-Bridge connectors (both
 * speak plain IMAP, so the message-input shape, id basis, and metadata are
 * identical — only the `service` literal differs). Stores HEADERS, a capped
 * plain-text PREVIEW, and attachment METADATA (filename/size/mimetype) ONLY.
 * NEVER attachment bytes and NEVER a full message body. Returns null when the
 * message carries no id basis.
 */
export function mapImapLikeMessageToItem<S extends string>(
  service: S,
  input: ImapMessageInput,
  ctx: ImapMappingContext,
): MappedRow<S, "email"> | null {
  if (
    (input.messageId === null || input.messageId.trim() === "") &&
    (!Number.isFinite(input.uid) || input.uid <= 0)
  ) {
    return null;
  }

  const externalId = imapExternalId({
    messageId: input.messageId,
    mailbox: input.mailbox,
    uidValidity: input.uidValidity,
    uid: input.uid,
  });

  const subject = input.subject?.trim() ?? "";
  const title = cutWithEllipsis(subject === "" ? "(no subject)" : subject, TITLE_MAX);
  const bodyPreview = cutWithEllipsis(input.preview ?? "", PREVIEW_MAX);
  const modifiedAt = parseDateMs(input.date) ?? ctx.syncedAt;

  // Attachment METADATA only — filename, size, mimetype. No content field exists.
  const attachments = input.attachments.map((a) => ({
    filename: a.filename,
    sizeBytes: a.sizeBytes,
    mimeType: a.mimeType,
  }));

  const participants = [...input.from, ...input.to, ...(input.cc ?? [])];

  const metadata: Record<string, unknown> = {
    mailbox: input.mailbox,
    uid: input.uid,
    uidValidity: input.uidValidity,
    messageId: input.messageId,
    from: [...input.from],
    to: [...input.to],
    cc: [...(input.cc ?? [])],
    participants,
    attachments,
    attachmentCount: attachments.length,
  };

  return {
    service,
    type: TYPE,
    externalId,
    title,
    bodyPreview,
    url: null,
    canonicalUrl: null,
    modifiedAt,
    metadata,
    syncedAt: ctx.syncedAt,
  };
}

/**
 * Pure mapper: an IMAP message header/attachment-metadata/preview view → an
 * `imap:email` IndexedItem. Thin wrapper over {@link mapImapLikeMessageToItem}.
 */
export function mapImapMessageToItem(
  input: ImapMessageInput,
  ctx: ImapMappingContext,
): ImapMappedRow | null {
  return mapImapLikeMessageToItem(SERVICE, input, ctx);
}
