import type { IndexedItemBodyInput } from "../index/item-store.ts";
import { stripQuotedTail } from "../string/email-quoted-text.ts";
import { plainTextFromHtmlLines } from "../string/html-plain-text-lines.ts";
import type { SyncContext } from "../sync/types.ts";
import { modifiedMsFromIso } from "./microsoft-graph-sync-shared.ts";
import { OUTLOOK_MAIL_META_VERSION } from "./outlook-mail-meta.ts";
import { asRecord, stringField } from "./unknown-record.ts";

/** One Outlook mail as an index row. */

export const OUTLOOK_SERVICE_ID = "outlook";

/** A folder read beside the inbox; its rows say so in `metadata.folder`. A row without one is from the inbox. */
export type OutlookExtraFolder = "sent" | "archive";

/** As many recipients of one mail as are kept. */
const RECIPIENTS_KEPT = 50;

export type GraphMessage = {
  id?: string;
  subject?: string;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  receivedDateTime?: string;
  lastModifiedDateTime?: string;
  webLink?: string;
  isRead?: boolean;
  from?: { emailAddress?: { name?: string; address?: string } };
  toRecipients?: unknown;
  "@removed"?: { reason?: string };
};

/** "Dana Levi <dana@example.com>, kim@example.com": the form that Gmail's `To` header has. */
function recipientsText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const found = value.flatMap((entry: unknown) => {
    const mail = asRecord(asRecord(entry)?.["emailAddress"]);
    const address = mail === undefined ? undefined : stringField(mail, "address");
    if (mail === undefined || address === undefined || address === "") return [];
    const name = stringField(mail, "name");
    return [
      name === undefined || name === "" || name === address ? address : `${name} <${address}>`,
    ];
  });
  return found.length === 0 ? undefined : found.slice(0, RECIPIENTS_KEPT).join(", ");
}

/** The message's indexed body: its text with the quoted tail stripped, or its preview when that is empty. */
function messageBodyInput(m: GraphMessage): IndexedItemBodyInput {
  const raw = typeof m.body?.content === "string" ? m.body.content : "";
  // `parseODataDeltaPage` validates only the top-level `value` array and casts
  // each element to `GraphMessage` without runtime validation — this is
  // external JSON, so `contentType` can be any JSON type. A non-string here
  // (or absent) must fall through to the HTML path (the safe default: HTML
  // stripping on plain text is a no-op-ish pass through `plainTextFromHtmlLines`
  // that only collapses whitespace), not throw and abort the whole sync page.
  const contentType =
    typeof m.body?.contentType === "string" ? m.body.contentType.toLowerCase() : "";
  const text = contentType === "text" ? raw : plainTextFromHtmlLines(raw);
  const body = stripQuotedTail(text);
  // Empty-body handling is a PAIR with `connectors/_lib/gmail/api.ts` — keep
  // the two arms in step. The `bodyPreview` arm is what stops a body-less
  // message from claiming completeness (a declared-full `body: ""` would
  // latch `body_complete = 1` and permanently hide the item from
  // `index.rebody`). Graph's ~255-char `bodyPreview` is still in the
  // `$select` projection and still fetched, so handing it over here costs
  // nothing and keeps the message searchable at `body_complete = 0`.
  const preview = typeof m.bodyPreview === "string" ? m.bodyPreview : "";
  return body === "" ? { bodyPreview: preview } : { body };
}

/** The sender as a person id, or null when the message names no address. */
function messageAuthorId(ctx: SyncContext, m: GraphMessage): string | null {
  const addr = m.from?.emailAddress?.address;
  if (addr === undefined || addr === "") return null;
  const fromName = m.from?.emailAddress?.name;
  return ctx.resolvePerson({
    canonicalEmail: addr,
    displayName: fromName !== undefined && fromName !== "" ? fromName : addr,
  });
}

export function upsertOutlookMessage(
  ctx: SyncContext,
  m: GraphMessage,
  now: number,
  folder?: OutlookExtraFolder,
): void {
  const id = m.id;
  if (id === undefined || id === "") {
    return;
  }
  const subject = typeof m.subject === "string" && m.subject !== "" ? m.subject : "(no subject)";
  const bodyInput = messageBodyInput(m);
  const url = typeof m.webLink === "string" ? m.webLink : null;
  const modified = modifiedMsFromIso(m.lastModifiedDateTime ?? m.receivedDateTime, now);
  const authorId = messageAuthorId(ctx, m);
  const to = folder === undefined ? undefined : recipientsText(m.toRecipients);

  ctx.upsertItem({
    service: OUTLOOK_SERVICE_ID,
    type: "email",
    externalId: id,
    title: subject.length > 512 ? subject.slice(0, 512) : subject,
    ...bodyInput,
    url,
    canonicalUrl: url,
    modifiedAt: modified,
    authorId,
    metadata: {
      receivedDateTime: m.receivedDateTime,
      folder,
      to,
      // Omission over guessing: only a boolean from Graph is recorded, so a row without it stays
      // below the metadata version and `index.rebody` can still recover it.
      ...(typeof m.isRead === "boolean"
        ? { is_read: m.isRead, meta_v: OUTLOOK_MAIL_META_VERSION }
        : {}),
    },
    pinned: false,
    syncedAt: now,
  });
}
