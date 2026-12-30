import type { SyncContext } from "../sync/types.ts";
import {
  fetchMicrosoftGraphJson,
  MicrosoftGraphHttpError,
  parseODataDeltaPage,
} from "./microsoft-graph-sync-shared.ts";
import {
  type GraphMessage,
  OUTLOOK_SERVICE_ID,
  type OutlookExtraFolder,
  upsertOutlookMessage,
} from "./outlook-message.ts";
import { asRecord, numberField } from "./unknown-record.ts";

/**
 * The mail of the `outlook` syncable: one delta page per folder and run. Graph has no delta over the
 * whole mailbox (a 400), so each folder has its own place. A mail that leaves a folder comes back
 * there as `@removed`, and in its new folder it has another id.
 *
 * The inbox is the main stream: its error is the sync's error. Sent and Archive never throw, so a
 * folder that cannot be read never costs the inbox its progress.
 */

const GRAPH = "https://graph.microsoft.com/v1.0";
const PAGE_SIZE = 50;
const FIELDS =
  "id,subject,bodyPreview,body,receivedDateTime,lastModifiedDateTime,webLink,from,isRead";
/** The inbox drains one page per run with immediate continuations: these keep a settled folder, and one that fails, to about one request per scheduled run. */
const CHECK_INTERVAL_MS = 4 * 60 * 1000;
const NO_FOLDER_RETRY_MS = 24 * 60 * 60 * 1000;

const EXTRA_FOLDERS: Readonly<Record<OutlookExtraFolder, { path: string; name: string }>> = {
  sent: { path: "sentitems", name: "Sent" },
  archive: { path: "archive", name: "Archive" },
};

export type OutlookFolderCursor = {
  /** A `nextLink` while `draining`, the `deltaLink` once settled, `null` before the first page. */
  readonly nextUrl: string | null;
  readonly draining?: boolean;
  /** Epoch ms of the last answer. */
  readonly checkedAt?: number;
  /** No request before this (epoch ms). */
  readonly retryAt?: number;
};

export function decodeFolderCursor(v: unknown): OutlookFolderCursor | undefined {
  const rec = asRecord(v);
  const nextUrl = rec?.["nextUrl"];
  if (rec === undefined || (nextUrl !== null && typeof nextUrl !== "string")) return undefined;
  const checkedAt = numberField(rec, "checkedAt");
  const retryAt = numberField(rec, "retryAt");
  return {
    nextUrl,
    ...(rec["draining"] === true ? { draining: true } : {}),
    ...(checkedAt === undefined ? {} : { checkedAt }),
    ...(retryAt === undefined ? {} : { retryAt }),
  };
}

type Page = {
  readonly nextUrl: string | null;
  readonly upserted: number;
  readonly deleted: number;
  readonly bytes: number;
  readonly hasMore: boolean;
};

function linksOf(json: unknown): { nextUrl: string | null; hasMore: boolean } {
  const parsed = parseODataDeltaPage(json);
  const next = parsed["@odata.nextLink"] ?? "";
  if (next !== "") return { nextUrl: next, hasMore: true };
  const delta = parsed["@odata.deltaLink"] ?? "";
  return { nextUrl: delta === "" ? null : delta, hasMore: false };
}

async function readPage(
  ctx: SyncContext,
  token: string,
  nextUrl: string | null,
  folder?: OutlookExtraFolder,
): Promise<Page> {
  const path = folder === undefined ? "inbox" : EXTRA_FOLDERS[folder].path;
  const fields = folder === undefined ? FIELDS : `${FIELDS},toRecipients`;
  const { json, bytes } = await fetchMicrosoftGraphJson(
    ctx,
    token,
    nextUrl,
    `${GRAPH}/me/mailFolders/${path}/messages/delta?$top=${String(PAGE_SIZE)}&$select=${fields}`,
    "Outlook",
  );
  const values = (parseODataDeltaPage(json).value ?? []) as GraphMessage[];
  const now = Date.now();
  let upserted = 0;
  let deleted = 0;
  for (const msg of values) {
    const removed = msg["@removed"] !== undefined && msg["@removed"] !== null;
    const id = msg.id;
    if (removed && id !== undefined && id !== "") {
      ctx.deleteItem(OUTLOOK_SERVICE_ID, id);
      deleted += 1;
      continue;
    }
    upsertOutlookMessage(ctx, msg, now, folder);
    upserted += 1;
  }
  return { ...linksOf(json), upserted, deleted, bytes };
}

const NOTHING = { upserted: 0, deleted: 0, bytes: 0, hasMore: false } as const;

/** A stored link that Graph no longer knows (410): the folder is read from its start again. */
function linkExpired(err: unknown, nextUrl: string | null): boolean {
  return err instanceof MicrosoftGraphHttpError && err.status === 410 && nextUrl !== null;
}

/** One page of the inbox. Its errors are the sync's, but for an expired link, which starts it again. */
export async function runInboxStep(
  ctx: SyncContext,
  token: string,
  nextUrl: string | null,
): Promise<Page> {
  try {
    return await readPage(ctx, token, nextUrl);
  } catch (err) {
    if (!linkExpired(err, nextUrl)) throw err;
    ctx.logger.warn(
      { serviceId: OUTLOOK_SERVICE_ID, folder: "inbox" },
      "Outlook no longer knows where the last sync stopped; the folder is read again from its start",
    );
    return { ...NOTHING, nextUrl: null };
  }
}

export type FolderStepResult = Omit<Page, "nextUrl"> & {
  readonly half: OutlookFolderCursor | undefined;
  /** The folder's name when it could not be read in this run. */
  readonly failed?: string;
};

function isDue(half: OutlookFolderCursor | undefined, now: number): boolean {
  if (half === undefined) return true;
  if (half.retryAt !== undefined && now < half.retryAt) return false;
  if (half.draining === true) return true;
  return half.checkedAt === undefined || now - half.checkedAt >= CHECK_INTERVAL_MS;
}

function afterError(
  ctx: SyncContext,
  folder: OutlookExtraFolder,
  half: OutlookFolderCursor | undefined,
  now: number,
  err: unknown,
): FolderStepResult {
  const status = err instanceof MicrosoftGraphHttpError ? err.status : undefined;
  if (status === 404) {
    // Not every mailbox has an archive folder. That is no failure to report.
    return { ...NOTHING, half: { nextUrl: null, retryAt: now + NO_FOLDER_RETRY_MS } };
  }
  ctx.logger.warn(
    { serviceId: OUTLOOK_SERVICE_ID, folder, status },
    "An Outlook folder could not be read in this run; the inbox is unaffected",
  );
  const retryAt = now + CHECK_INTERVAL_MS;
  if (linkExpired(err, half?.nextUrl ?? null))
    return { ...NOTHING, half: { nextUrl: null, retryAt } };
  return {
    ...NOTHING,
    half: {
      nextUrl: half?.nextUrl ?? null,
      ...(half?.draining === true ? { draining: true } : {}),
      retryAt,
    },
    failed: EXTRA_FOLDERS[folder].name,
  };
}

/** One page of Sent or Archive when it is due. Never throws. */
export async function runExtraFolderStep(
  ctx: SyncContext,
  token: string,
  folder: OutlookExtraFolder,
  half: OutlookFolderCursor | undefined,
  now: number,
): Promise<FolderStepResult> {
  if (!isDue(half, now)) return { ...NOTHING, half };
  try {
    const { nextUrl, ...page } = await readPage(ctx, token, half?.nextUrl ?? null, folder);
    const draining = page.hasMore ? { draining: true } : {};
    return { ...page, half: { nextUrl, ...draining, checkedAt: now } };
  } catch (err) {
    return afterError(ctx, folder, half, now, err);
  }
}
