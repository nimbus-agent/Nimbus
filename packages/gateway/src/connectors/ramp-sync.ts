import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { httpFailed, notJson, requestFailed, unexpectedAnswer } from "../sync/request-failed.ts";
import {
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { connectorFetch, type FetchOutcome } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { mapRampTransactionToItem } from "./ramp-transaction-mapping.ts";
import { asRecord } from "./unknown-record.ts";

const SERVICE_ID = "ramp";
const CURSOR_PREFIX = "nimbus-ramp1:";
const BASE = "https://api.ramp.com";
const TOKEN_PATH = "/developer/v1/token";
const TRANSACTIONS_PATH = "/developer/v1/transactions?page_size=100";
const TOKEN_SCOPE = "transactions:read";
const MAX_PAGES = 20;

type RampCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies RampCursorV1);
}

export type RampSyncableOptions = {
  ensureRampMcpRunning: () => Promise<void>;
};

interface RampCreds {
  readonly clientId: string;
  readonly clientSecret: string;
}

async function loadCreds(ctx: SyncContext): Promise<RampCreds | null> {
  const clientId = (await ctx.getSecret("client_id"))?.trim() ?? "";
  const clientSecret = (await ctx.getSecret("client_secret"))?.trim() ?? "";
  if (clientId === "" || clientSecret === "") {
    return null;
  }
  return { clientId, clientSecret };
}

/** A token, or why there is none. */
type Login =
  | { readonly token: string; readonly bytes: number; readonly failure: null }
  | { readonly token: null; readonly bytes: number; readonly failure: SyncRequestFailedError };

async function exchangeToken(ctx: SyncContext, creds: RampCreds): Promise<Login> {
  const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`, "utf8").toString("base64");
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    scope: TOKEN_SCOPE,
  });
  const outcome = await connectorFetch(ctx, SERVICE_ID, `${BASE}${TOKEN_PATH}`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
  });
  if (outcome.kind === "http_error") {
    return {
      token: null,
      bytes: outcome.bytes,
      failure: httpFailed("ramp token exchange", outcome.status),
    };
  }
  if (outcome.kind === "parse_error") {
    ctx.logger.warn({ serviceId: SERVICE_ID }, "ramp token exchange returned invalid JSON");
    return { token: null, bytes: outcome.bytes, failure: notJson("ramp token exchange") };
  }
  const parsed = outcome.parsed as { access_token?: unknown };
  if (typeof parsed.access_token !== "string" || parsed.access_token === "") {
    ctx.logger.warn({ serviceId: SERVICE_ID }, "ramp token exchange returned no access_token");
    return { token: null, bytes: outcome.bytes, failure: unexpectedAnswer("ramp token exchange") };
  }
  return { token: parsed.access_token, bytes: outcome.bytes, failure: null };
}

function rampGet(ctx: SyncContext, token: string, url: string): Promise<FetchOutcome> {
  return connectorFetch(ctx, SERVICE_ID, url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
}

function extractTransactions(parsed: unknown): unknown[] {
  const data = asRecord(parsed)?.["data"];
  return Array.isArray(data) ? data : [];
}

function nextPageUrl(parsed: unknown): string | null {
  const page = asRecord(asRecord(parsed)?.["page"]);
  const next = page?.["next"];
  return typeof next === "string" && next !== "" ? next : null;
}

function upsertTransactions(
  ctx: SyncContext,
  transactions: readonly unknown[],
  now: number,
): number {
  return upsertMapped(ctx, transactions, (t) => mapRampTransactionToItem(t, { syncedAt: now }));
}

interface PageWalkState {
  token: string;
  bytes: number;
  reExchanged: boolean;
}

interface PageFetchResult {
  readonly outcome: FetchOutcome;
  /** Why a mid-cycle re-exchange minted no fresh token, else null. */
  readonly reExchangeFailed: SyncRequestFailedError | null;
}

/**
 * Fetch one transactions page, re-exchanging the access token ONCE on a 401
 * (the token may have expired mid-cycle) and retrying the same page. Mutates the
 * byte/token/re-exchange counters on `state`.
 */
async function fetchTransactionsPage(
  ctx: SyncContext,
  creds: RampCreds,
  url: string,
  state: PageWalkState,
): Promise<PageFetchResult> {
  let outcome = await rampGet(ctx, state.token, url);
  state.bytes += outcome.bytes;

  if (outcome.kind === "http_error" && outcome.status === 401 && !state.reExchanged) {
    state.reExchanged = true;
    const refreshed = await exchangeToken(ctx, creds);
    state.bytes += refreshed.bytes;
    if (refreshed.token === null) {
      return { outcome, reExchangeFailed: refreshed.failure };
    }
    state.token = refreshed.token;
    outcome = await rampGet(ctx, state.token, url);
    state.bytes += outcome.bytes;
  }
  return { outcome, reExchangeFailed: null };
}

/** The page's body, or null when a later page could not be read; the first page fails the run. */
function readTransactionsPage(
  fetched: Awaited<ReturnType<typeof fetchTransactionsPage>>,
  page: number,
): { readonly parsed: unknown } | null {
  const { outcome, reExchangeFailed } = fetched;
  if (reExchangeFailed === null && outcome.kind === "ok") return { parsed: outcome.parsed };
  if (page > 0) return null;
  if (reExchangeFailed !== null) throw reExchangeFailed;
  if (outcome.kind !== "ok") throw requestFailed("ramp transactions", outcome);
  return null;
}

export function createRampSyncable(options: RampSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureRampMcpRunning();
      const creds = await loadCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }

      const auth = await exchangeToken(ctx, creds);
      if (auth.token === null) {
        throw auth.failure;
      }

      const now = Date.now();
      let totalUpserted = 0;
      const state: PageWalkState = { token: auth.token, bytes: auth.bytes, reExchanged: false };
      // Cursor pagination: `page.next` is a full URL to the next page (or null
      // at the end). Walk a single forward pass per cycle, page-capped.
      let url: string | null = `${BASE}${TRANSACTIONS_PATH}`;
      for (let page = 0; page < MAX_PAGES && url !== null; page += 1) {
        const body = readTransactionsPage(
          await fetchTransactionsPage(ctx, creds, url, state),
          page,
        );
        if (body === null) {
          break;
        }
        totalUpserted += upsertTransactions(ctx, extractTransactions(body.parsed), now);
        url = nextPageUrl(body.parsed);
      }

      return syncPassCursorSuccess(t0, state.bytes, pass1Cursor(), totalUpserted);
    },
  };
}
