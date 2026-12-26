/**
 * The Azure subscriptions the saved app can read, asked for over HTTPS as that app.
 *
 * Not through the `az` command: `az` does not read AZURE_CLIENT_ID and its companions, so it acts as
 * whoever last ran `az login`, or refuses; and `az login` takes a client secret only as an argument.
 */
import { clampSyncTitle, syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import {
  httpFailed,
  notJson,
  redirectRefused,
  signInFailed,
  unexpectedAnswer,
  unreachable,
} from "../sync/request-failed.ts";
import {
  type Syncable,
  type SyncContext,
  SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import {
  AZURE_MANAGEMENT_SCOPE,
  type AzureCredentials,
  requestAzureToken,
} from "./_lib/azure-token.ts";
import { AZURE_QUERY_HOST, acceptableNextLink } from "./azure-cost-query.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { fetchSameOriginOnly, RedirectRefusedError } from "./same-origin-fetch.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "azure";
const CURSOR_PREFIX = "nimbus-az1:";
/** The first word of every failure of the list, and what the owner reads in the connector's status. */
const WHAT = "azure subscriptions";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_PAGES = 10;
/** https://learn.microsoft.com/en-us/rest/api/resources/subscriptions/list */
const SUBSCRIPTIONS_URL = `https://${AZURE_QUERY_HOST}/subscriptions?api-version=2022-12-01`;

type SubscriptionPage = {
  readonly value: readonly unknown[];
  readonly next: string | null;
  readonly bytes: number;
};

/** All three, or null: a half-filled sign-in is not configured, not a failure. */
async function savedApp(ctx: SyncContext): Promise<AzureCredentials | null> {
  const tenantId = (await ctx.getSecret("tenant_id"))?.trim() ?? "";
  const clientId = (await ctx.getSecret("client_id"))?.trim() ?? "";
  const clientSecret = (await ctx.getSecret("client_secret"))?.trim() ?? "";
  return tenantId === "" || clientId === "" || clientSecret === ""
    ? null
    : { tenantId, clientId, clientSecret };
}

async function signIn(ctx: SyncContext, app: AzureCredentials): Promise<string> {
  const answer = await requestAzureToken(app, AZURE_MANAGEMENT_SCOPE);
  if (answer.kind === "token") return answer.token;
  const reason = answer.kind === "gap" ? answer.reason : "Azure's sign-in could not be reached";
  ctx.logger.warn({ serviceId: SERVICE_ID, reason }, "azure sync: could not sign in");
  throw signInFailed(SERVICE_ID);
}

async function requestPage(
  url: string,
  token: string,
): Promise<{ readonly status: number; readonly ok: boolean; readonly text: string }> {
  try {
    const res = await fetchSameOriginOnly(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return { status: res.status, ok: res.ok, text: await res.text() };
  } catch (err) {
    throw err instanceof RedirectRefusedError ? redirectRefused(WHAT) : unreachable(WHAT);
  }
}

async function readPage(ctx: SyncContext, url: string, token: string): Promise<SubscriptionPage> {
  await ctx.rateLimiter.acquire("azure");
  const { status, ok, text } = await requestPage(url, token);
  if (!ok) throw httpFailed(WHAT, status);
  let root: Record<string, unknown> | undefined;
  try {
    root = asRecord(JSON.parse(text) as unknown);
  } catch {
    throw notJson(WHAT);
  }
  const value = root?.["value"];
  if (!Array.isArray(value)) throw unexpectedAnswer(WHAT);
  return { value, next: stringField(root ?? {}, "nextLink") ?? null, bytes: text.length };
}

/** 1 when the entry was stored, 0 when it names no subscription. */
function upsertSubscription(ctx: SyncContext, entry: unknown, now: number): number {
  const rec = asRecord(entry) ?? {};
  const id = stringField(rec, "subscriptionId") ?? "";
  if (id === "") return 0;
  const name = stringField(rec, "displayName") ?? "";
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "subscription",
    externalId: id,
    title: clampSyncTitle(name === "" ? id : name),
    bodyPreview: id,
    url: null,
    canonicalUrl: null,
    modifiedAt: now,
    authorId: null,
    metadata: { subscriptionId: id },
    pinned: false,
    syncedAt: now,
  });
  return 1;
}

/** Page 1 decides whether the run failed; a later page that fails keeps what was read. */
async function readSubscriptions(
  ctx: SyncContext,
  token: string,
): Promise<{ readonly upserted: number; readonly bytes: number; readonly truncated?: string }> {
  const seen = new Set<string>();
  const now = Date.now();
  let upserted = 0;
  let bytes = 0;
  let truncated: string | undefined;
  let url: string | null = SUBSCRIPTIONS_URL;
  while (url !== null) {
    let page: SubscriptionPage;
    try {
      page = await readPage(ctx, url, token);
    } catch (err) {
      if (seen.size === 0 || !(err instanceof SyncRequestFailedError)) throw err;
      ctx.logger.warn(
        { serviceId: SERVICE_ID, reason: err.message },
        "azure sync: a later page of subscriptions could not be read",
      );
      truncated = "azure_later_page_failed";
      break;
    }
    seen.add(new URL(url).toString());
    bytes += page.bytes;
    for (const entry of page.value) upserted += upsertSubscription(ctx, entry, now);
    url = page.next;
    if (url !== null && (seen.size >= MAX_PAGES || !acceptableNextLink(url, seen))) {
      ctx.logger.warn(
        { serviceId: SERVICE_ID, pages: seen.size },
        "azure sync: the next page of subscriptions was not followed",
      );
      truncated = seen.size >= MAX_PAGES ? "azure_page_cap" : "azure_next_link_refused";
      break;
    }
  }
  return { upserted, bytes, ...(truncated === undefined ? {} : { truncated }) };
}

export type AzureSyncableOptions = {
  ensureAzureMcpRunning: () => Promise<void>;
};

export function createAzureSyncable(options: AzureSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 120 * 1000,
    initialSyncDepthDays: 1,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureAzureMcpRunning();
      const app = await savedApp(ctx);
      if (app === null) return syncNoopResult(cursor, t0);

      const { upserted, bytes, truncated } = await readSubscriptions(ctx, await signIn(ctx, app));
      if (upserted === 0) {
        ctx.logger.info(
          { serviceId: SERVICE_ID },
          "azure sync: the saved app can read no subscription (give it the Reader role on one)",
        );
      }
      const nextCursor = encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 });
      return {
        ...syncPassCursorSuccess(t0, bytes, nextCursor, upserted),
        ...(truncated === undefined ? {} : { truncated }),
      };
    },
  };
}
