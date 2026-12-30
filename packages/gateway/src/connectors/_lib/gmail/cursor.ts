import { decodeNimbusJsonCursorPayload, encodeNimbusJsonCursor } from "../../nimbus-json-cursor.ts";

// Bumped from "nimbus-gml1:" (2026-12-30): an old cursor starts the first pass again ONCE, which corrects
// the labels stored while label changes were ignored and removes spam and binned mail.
export const GMAIL_CURSOR_PREFIX = "nimbus-gml2:";

/** What the first pass removes after it has listed the mail. */
export type GmailCleanLabel = "SPAM" | "TRASH";

/**
 * `startHistoryId` is read BEFORE the first page of the list, so that what changes while the pages are
 * read is seen afterwards. `pending`: messages of the last history page that are still to be looked at;
 * no new page is read before they are done.
 */
export type GmailSyncCursor =
  | {
      v: 2;
      phase: "list";
      q: string;
      pageToken: string | null;
      startHistoryId: string;
    }
  | {
      v: 2;
      phase: "clean";
      label: GmailCleanLabel;
      pageToken: string | null;
      startHistoryId: string;
    }
  | {
      v: 2;
      phase: "delta";
      startHistoryId: string;
      pageToken: string | null;
      pending?: readonly string[];
    };

export function encodeGmailSyncCursor(c: GmailSyncCursor): string {
  return encodeNimbusJsonCursor(GMAIL_CURSOR_PREFIX, c);
}

function pendingIn(value: unknown): { pending?: readonly string[] } {
  if (!Array.isArray(value)) return {};
  const pending = value.filter((id): id is string => typeof id === "string" && id !== "");
  return pending.length === 0 ? {} : { pending };
}

export function decodeGmailSyncCursor(raw: string): GmailSyncCursor | undefined {
  const o = decodeNimbusJsonCursorPayload(raw, GMAIL_CURSOR_PREFIX);
  if (o == null || typeof o !== "object" || Array.isArray(o)) return undefined;
  const r = o as Record<string, unknown>;
  const { v, phase, q, label, pageToken, startHistoryId } = r;
  if (v !== 2 || typeof startHistoryId !== "string" || startHistoryId === "") return undefined;
  if (pageToken !== null && typeof pageToken !== "string") return undefined;
  if (phase === "list" && typeof q === "string") return { v, phase, q, pageToken, startHistoryId };
  if (phase === "clean" && (label === "SPAM" || label === "TRASH")) {
    return { v, phase, label, pageToken, startHistoryId };
  }
  return phase === "delta"
    ? { v, phase, startHistoryId, pageToken, ...pendingIn(r["pending"]) }
    : undefined;
}
