import type { SyncContext } from "../../../sync/types.ts";
import {
  extractErrorMessage,
  fetchProfile,
  GMAIL_SERVICE_ID,
  gmailFetchJson,
  type HistoryRecord,
} from "./api.ts";
import { isIndexed } from "./apply-messages.ts";

/** What a page of history asks for: ids to delete, and ids whose message has to be looked at. */
export type GmailHistoryChanges = {
  readonly deleted: readonly string[];
  readonly look: readonly string[];
};

type LabelChange = NonNullable<HistoryRecord["labelsAdded"]>[number];

const idOf = (entry: { message?: { id?: string } }): string[] => {
  const id = entry.message?.id;
  return typeof id === "string" && id !== "" ? [id] : [];
};

/** Out of spam or out of the bin: the message is not in the index and has to come back. */
function isRescued(change: LabelChange): boolean {
  const labels = change.labelIds ?? [];
  return labels.includes("SPAM") || labels.includes("TRASH");
}

/**
 * The changes of one page, each message once. The records are in the order of time, so a later one wins.
 * A label change of a message that is not in the index (older than the first pass) is left alone.
 */
export function changesInHistory(
  ctx: SyncContext,
  records: readonly HistoryRecord[],
): GmailHistoryChanges {
  const last = new Map<string, "deleted" | "look">();
  for (const record of records) {
    for (const id of (record.messagesAdded ?? []).flatMap(idOf)) last.set(id, "look");
    const removed = record.labelsRemoved ?? [];
    const relabelled = [...(record.labelsAdded ?? []), ...removed].flatMap(idOf);
    const rescued = removed.filter(isRescued).flatMap(idOf);
    for (const id of [...relabelled.filter((id) => isIndexed(ctx, id)), ...rescued]) {
      last.set(id, "look");
    }
    for (const id of (record.messagesDeleted ?? []).flatMap(idOf)) last.set(id, "deleted");
  }
  const which = (what: "deleted" | "look"): string[] =>
    [...last].filter(([, change]) => change === what).map(([id]) => id);
  return { deleted: which("deleted"), look: which("look") };
}

export async function fetchGmailHistoryOrReset(
  ctx: SyncContext,
  accessToken: string,
  decoded: { startHistoryId: string; pageToken: string | null },
): Promise<{ kind: "ok"; json: unknown; bytes: number } | { kind: "reset" }> {
  const u = new URL("https://gmail.googleapis.com/gmail/v1/users/me/history");
  u.searchParams.set("startHistoryId", decoded.startHistoryId);
  u.searchParams.set("maxResults", "100");
  if (decoded.pageToken !== null && decoded.pageToken !== "") {
    u.searchParams.set("pageToken", decoded.pageToken);
  }
  for (const ht of ["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"] as const) {
    u.searchParams.append("historyTypes", ht);
  }
  try {
    const res = await gmailFetchJson(ctx, accessToken, u.toString());
    return { kind: "ok", json: res.json, bytes: res.bytes };
  } catch (e) {
    if (extractErrorMessage(e).includes("404")) {
      ctx.logger.warn(
        { service: GMAIL_SERVICE_ID },
        "Gmail history expired or invalid; resetting list sync",
      );
      return { kind: "reset" };
    }
    throw e;
  }
}

export async function resolveDeltaHistoryId(
  ctx: SyncContext,
  accessToken: string,
  candidate: string | undefined,
): Promise<string> {
  if (typeof candidate === "string" && candidate !== "") {
    return candidate;
  }
  const profile = await fetchProfile(ctx, accessToken);
  const fallback = profile.historyId;
  if (typeof fallback !== "string" || fallback === "") {
    throw new Error("Gmail sync failed: history response missing historyId");
  }
  return fallback;
}
