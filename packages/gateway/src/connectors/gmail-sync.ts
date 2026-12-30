import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import {
  fetchProfile,
  GMAIL_SERVICE_ID,
  gmailFetchJson,
  listQueryForInitial,
  parseHistoryList,
  parseMessagesList,
} from "./_lib/gmail/api.ts";
import { applyMessages, type GmailApplied, removeMessages } from "./_lib/gmail/apply-messages.ts";
import {
  decodeGmailSyncCursor,
  encodeGmailSyncCursor,
  GMAIL_CURSOR_PREFIX,
  type GmailSyncCursor,
} from "./_lib/gmail/cursor.ts";
import {
  changesInHistory,
  fetchGmailHistoryOrReset,
  resolveDeltaHistoryId,
} from "./_lib/gmail/history.ts";

/** Messages fetched in one run: a page of the list, or as many of a history page. */
const MESSAGES_PER_RUN = 50;
/** Ids only, nothing is fetched for them. */
const CLEAN_PAGE_SIZE = 500;
const INITIAL_DEPTH_DAYS = 30;

export type { GmailSyncCursor } from "./_lib/gmail/cursor.ts";
export { decodeGmailSyncCursor, encodeGmailSyncCursor };

export type GmailSyncableOptions = {
  ensureGoogleMcpRunning: () => Promise<void>;
};

type ListCursor = Extract<GmailSyncCursor, { phase: "list" }>;
type CleanCursor = Extract<GmailSyncCursor, { phase: "clean" }>;
type DeltaCursor = Extract<GmailSyncCursor, { phase: "delta" }>;

type Run = { readonly ctx: SyncContext; readonly token: string; readonly now: number };
type Step = GmailApplied & {
  readonly next: GmailSyncCursor;
  readonly hasMore: boolean;
  readonly bytes: number;
};

async function messagesPage(
  { ctx, token }: Run,
  params: Readonly<Record<string, string>>,
  pageToken: string | null,
) {
  const u = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
  for (const [key, value] of Object.entries(params)) u.searchParams.set(key, value);
  if (pageToken !== null && pageToken !== "") u.searchParams.set("pageToken", pageToken);
  const { json, bytes } = await gmailFetchJson(ctx, token, u.toString());
  const { messages = [], nextPageToken = "" } = parseMessagesList(json);
  const entries = messages.flatMap(({ id, threadId }) =>
    id === undefined || id === "" ? [] : [{ id, ...(threadId === undefined ? {} : { threadId }) }],
  );
  return { entries, bytes, nextPageToken: nextPageToken === "" ? null : nextPageToken };
}

async function firstCursor({ ctx, token }: Run): Promise<ListCursor> {
  const { historyId } = await fetchProfile(ctx, token);
  if (typeof historyId !== "string" || historyId === "") {
    throw new Error("Gmail sync failed: profile missing historyId");
  }
  const q = listQueryForInitial(INITIAL_DEPTH_DAYS);
  return { v: 2, phase: "list", q, pageToken: null, startHistoryId: historyId };
}

/** One page of the mail of the last 30 days. Gmail leaves spam and the bin out of it. */
async function listStep(run: Run, cursor: ListCursor): Promise<Step> {
  const { q, startHistoryId } = cursor;
  const params = { maxResults: String(MESSAGES_PER_RUN), q };
  const page = await messagesPage(run, params, cursor.pageToken);
  const applied = await applyMessages(run.ctx, run.token, run.now, page.entries, "list");
  const next: GmailSyncCursor =
    page.nextPageToken === null
      ? { v: 2, phase: "clean", label: "SPAM", pageToken: null, startHistoryId }
      : { ...cursor, pageToken: page.nextPageToken };
  return { ...applied, next, hasMore: true, bytes: page.bytes };
}

/** One page of the ids in spam, then in the bin, whatever their age: rows we have for them go. */
async function cleanStep(run: Run, cursor: CleanCursor): Promise<Step> {
  const { label, startHistoryId } = cursor;
  const params = {
    maxResults: String(CLEAN_PAGE_SIZE),
    labelIds: label,
    includeSpamTrash: "true",
  };
  const page = await messagesPage(run, params, cursor.pageToken);
  const ids = page.entries.map((entry) => entry.id);
  const applied = { itemsUpserted: 0, itemsDeleted: removeMessages(run.ctx, ids) };
  const step = { ...applied, bytes: page.bytes };
  if (page.nextPageToken !== null) {
    return { ...step, next: { ...cursor, pageToken: page.nextPageToken }, hasMore: true };
  }
  if (label === "SPAM") {
    return { ...step, next: { ...cursor, label: "TRASH", pageToken: null }, hasMore: true };
  }
  const next: DeltaCursor = { v: 2, phase: "delta", startHistoryId, pageToken: null };
  return { ...step, next, hasMore: false };
}

/** Looks at the first of `ids` and leaves the others for the next run. */
async function lookAt(run: Run, ids: readonly string[], after: DeltaCursor): Promise<Step> {
  const batch = ids.slice(0, MESSAGES_PER_RUN).map((id) => ({ id }));
  const applied = await applyMessages(run.ctx, run.token, run.now, batch, "delta");
  const pending = ids.slice(MESSAGES_PER_RUN);
  const { v, phase, startHistoryId, pageToken } = after;
  const next: DeltaCursor = {
    v,
    phase,
    startHistoryId,
    pageToken,
    ...(pending.length === 0 ? {} : { pending }),
  };
  return { ...applied, next, hasMore: pending.length > 0 || pageToken !== null, bytes: 0 };
}

async function deltaStep(run: Run, cursor: DeltaCursor): Promise<Step> {
  if (cursor.pending !== undefined) return await lookAt(run, cursor.pending, cursor);
  const { ctx, token } = run;
  const fetched = await fetchGmailHistoryOrReset(ctx, token, cursor);
  if (fetched.kind === "reset") return await listStep(run, await firstCursor(run));
  const history = parseHistoryList(fetched.json);
  const changes = changesInHistory(ctx, history.history ?? []);
  const nextPage = history.nextPageToken ?? "";
  const after: DeltaCursor =
    nextPage === ""
      ? {
          v: 2,
          phase: "delta",
          startHistoryId: await resolveDeltaHistoryId(ctx, token, history.historyId),
          pageToken: null,
        }
      : { v: 2, phase: "delta", startHistoryId: cursor.startHistoryId, pageToken: nextPage };
  const step = await lookAt(run, changes.look, after);
  const deleted = removeMessages(ctx, changes.deleted);
  return { ...step, itemsDeleted: step.itemsDeleted + deleted, bytes: fetched.bytes };
}

async function runStep(run: Run, raw: string | null): Promise<Step> {
  // Null, or a cursor from before this format: the first pass.
  if (raw?.startsWith(GMAIL_CURSOR_PREFIX) !== true) {
    return await listStep(run, await firstCursor(run));
  }
  const cursor = decodeGmailSyncCursor(raw);
  if (cursor === undefined) throw new Error("Gmail sync: corrupt cursor");
  if (cursor.phase === "list") return await listStep(run, cursor);
  return cursor.phase === "clean" ? await cleanStep(run, cursor) : await deltaStep(run, cursor);
}

export function createGmailSyncable(options: GmailSyncableOptions): Syncable {
  return {
    serviceId: GMAIL_SERVICE_ID,
    defaultIntervalMs: 5 * 60 * 1000,
    initialSyncDepthDays: INITIAL_DEPTH_DAYS,

    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      await options.ensureGoogleMcpRunning();
      const startedAt = Date.now();
      const token = await ctx.accessToken();
      const step = await runStep({ ctx, token, now: Date.now() }, cursor);
      return {
        cursor: encodeGmailSyncCursor(step.next),
        itemsUpserted: step.itemsUpserted,
        itemsDeleted: step.itemsDeleted,
        hasMore: step.hasMore,
        durationMs: Date.now() - startedAt,
        bytesTransferred: step.bytes,
      };
    },
  };
}
