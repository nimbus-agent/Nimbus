import { itemPrimaryKey } from "../../../index/item-key.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { fetchMessageMetadataOrNullOn404, GMAIL_SERVICE_ID, upsertGmailMessage } from "./api.ts";

export type GmailApplied = { readonly itemsUpserted: number; readonly itemsDeleted: number };

export function isIndexed(ctx: SyncContext, messageId: string): boolean {
  return ctx.itemExists(itemPrimaryKey(GMAIL_SERVICE_ID, messageId));
}

/** Deletes the rows we have for these messages; says how many there were. */
export function removeMessages(ctx: SyncContext, ids: readonly string[]): number {
  const held = ids.filter((id) => isIndexed(ctx, id));
  for (const id of held) ctx.deleteItem(GMAIL_SERVICE_ID, id);
  return held.length;
}

/**
 * Brings the index to what Gmail holds NOW for each message: a message that is gone (404), in spam or in
 * the bin leaves the index, any other is written. The caller limits how many it hands over.
 */
export async function applyMessages(
  ctx: SyncContext,
  accessToken: string,
  now: number,
  entries: ReadonlyArray<{ readonly id: string; readonly threadId?: string }>,
  stage: "list" | "delta",
): Promise<GmailApplied> {
  const fetched = await Promise.all(
    entries.map(async (entry) => ({
      entry,
      message: await fetchMessageMetadataOrNullOn404(ctx, accessToken, entry.id),
    })),
  );
  let itemsUpserted = 0;
  const gone: string[] = [];
  for (const { entry, message } of fetched) {
    if (message === null) {
      ctx.logger.warn(
        { service: GMAIL_SERVICE_ID, messageId: entry.id, stage },
        "Gmail messages.get returned 404; the message is not in the index",
      );
    }
    const labels = message?.labelIds ?? [];
    if (message === null || labels.includes("SPAM") || labels.includes("TRASH")) {
      gone.push(entry.id);
      continue;
    }
    message.id ??= entry.id;
    if ((message.threadId ?? "") === "" && entry.threadId !== undefined && entry.threadId !== "") {
      message.threadId = entry.threadId;
    }
    upsertGmailMessage(ctx, message, now);
    itemsUpserted += 1;
  }
  return { itemsUpserted, itemsDeleted: removeMessages(ctx, gone) };
}
