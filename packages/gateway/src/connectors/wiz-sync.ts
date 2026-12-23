import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import {
  RateLimitError,
  retryAfterDateFromHeader,
  type Syncable,
  type SyncContext,
  type SyncResult,
  syncNoopResult,
  UnauthenticatedError,
} from "../sync/types.ts";
import { connectorFetch, type FetchOutcome } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, stringField } from "./unknown-record.ts";
import { mapWizIssueToItem } from "./wiz-issue-mapping.ts";

const SERVICE_ID = "wiz";
const CURSOR_PREFIX = "nimbus-wiz1:";
const DEFAULT_API = "https://api.app.wiz.io/graphql";
const DEFAULT_AUTH = "https://auth.app.wiz.io/oauth/token";
const PAGE_SIZE = 100;
const MAX_PAGES_PER_CYCLE = 20;
// Two walks, so that old closed issues can never crowd out open ones. Closed issues are read too, so an issue closed
// upstream stops being an open finding.
const OPEN_STATUSES = ["OPEN", "IN_PROGRESS"];
const CLOSED_STATUSES = ["RESOLVED", "REJECTED"];
const ERROR_TEXT_MAX = 200;

// Wiz's schema is not public. These are the fields that three published clients of it all ask for: Palo Alto's Cortex
// XSOAR, Elastic's and Port's Wiz integrations.
const ISSUES_QUERY = `
query IssuesTable($first: Int, $after: String, $filterBy: IssueFilters) {
  issues: issuesV2(first: $first, after: $after, filterBy: $filterBy) {
    nodes {
      id
      type
      status
      severity
      createdAt
      updatedAt
      sourceRule {
        __typename
        ... on Control { id name description resolutionRecommendation }
        ... on CloudEventRule { id name description sourceType type }
        ... on CloudConfigurationRule { id name description remediationInstructions serviceType }
      }
      entitySnapshot {
        id
        type
        nativeType
        name
        cloudPlatform
        providerId
        region
        subscriptionExternalId
        subscriptionName
        tags
      }
      projects { id name slug riskProfile { businessImpact } }
    }
    pageInfo { hasNextPage endCursor }
  }
}
`;

type WizCursorV1 = { pass: number; openTruncated: boolean };

function encodeCursor(c: WizCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

/**
 * Whether the last successful sync stopped before the end of the open issues. `undefined`: not known (no sync yet, or one
 * from before this was recorded), which a reader must treat like a cut one.
 */
export function wizOpenIssuesTruncated(cursor: string | null): boolean | undefined {
  const cut = decodeNimbusJsonCursorObject(cursor, CURSOR_PREFIX)?.["openTruncated"];
  return typeof cut === "boolean" ? cut : undefined;
}

export type WizSyncableOptions = {
  ensureWizMcpRunning: () => Promise<void>;
};

interface WizCreds {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly apiUrl: string;
  readonly authUrl: string;
}

async function loadWizCreds(ctx: SyncContext): Promise<WizCreds | null> {
  const clientId = (await ctx.getSecret("client_id"))?.trim() ?? "";
  const clientSecret = (await ctx.getSecret("client_secret"))?.trim() ?? "";
  if (clientId === "" || clientSecret === "") {
    return null;
  }
  const apiUrlRaw = (await ctx.getSecret("api_url"))?.trim() ?? "";
  const authUrlRaw = (await ctx.getSecret("auth_url"))?.trim() ?? "";
  return {
    clientId,
    clientSecret,
    apiUrl: apiUrlRaw === "" ? DEFAULT_API : apiUrlRaw,
    authUrl: authUrlRaw === "" ? DEFAULT_AUTH : authUrlRaw,
  };
}

/** What a failed request throws, so that the scheduler records it: "nothing found" must never mean "nothing read". */
function failureOf(what: string, outcome: Exclude<FetchOutcome, { kind: "ok" }>): Error {
  if (outcome.kind === "parse_error") return new Error(`wiz: the ${what} answer could not be read`);
  const { status } = outcome;
  if (status === 401 || status === 403) {
    return new UnauthenticatedError(`wiz: the ${what} was refused (HTTP ${String(status)})`);
  }
  if (status === 429) {
    return new RateLimitError(
      retryAfterDateFromHeader(outcome.retryAfter ?? null, 60),
      "wiz: rate limited",
    );
  }
  return new Error(`wiz: the ${what} failed (HTTP ${String(status)})`);
}

async function fetchAccessToken(
  ctx: SyncContext,
  creds: WizCreds,
): Promise<{ token: string; bytes: number }> {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    audience: "wiz-api",
  });
  const outcome = await connectorFetch(ctx, SERVICE_ID, creds.authUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (outcome.kind !== "ok") throw failureOf("login", outcome);
  const token = asRecord(outcome.parsed)?.["access_token"];
  if (typeof token !== "string" || token === "") {
    throw new Error("wiz: the login answer has no access token");
  }
  return { token, bytes: outcome.bytes };
}

/** The first GraphQL error's own message, made safe to log and show. */
function graphqlErrorText(errors: unknown): string {
  const first = Array.isArray(errors) ? asRecord(errors[0] as unknown) : undefined;
  const text = stringField(first ?? {}, "message") ?? "no message";
  return text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, ERROR_TEXT_MAX);
}

async function wizGraphql(
  ctx: SyncContext,
  creds: WizCreds,
  token: string,
  variables: Record<string, unknown>,
): Promise<{ data: unknown; bytes: number }> {
  const outcome = await connectorFetch(ctx, SERVICE_ID, creds.apiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ query: ISSUES_QUERY, variables }),
  });
  if (outcome.kind !== "ok") throw failureOf("issues query", outcome);
  const envelope = asRecord(outcome.parsed);
  if (envelope?.["errors"] !== undefined) {
    throw new Error(`wiz: the issues query was refused: ${graphqlErrorText(envelope["errors"])}`);
  }
  return { data: envelope?.["data"], bytes: outcome.bytes };
}

function extractIssueNodes(parsed: unknown): {
  readonly nodes: unknown[];
  readonly endCursor: string | null;
  /** Undefined: the answer does not say. */
  readonly hasNextPage: boolean | undefined;
} {
  const root = asRecord(parsed) ?? {};
  const issues = asRecord(root["issues"]) ?? {};
  const nodes = issues["nodes"];
  if (!Array.isArray(nodes)) throw new Error("wiz: the issues answer has no list of issues");
  const pageInfo = asRecord(issues["pageInfo"]) ?? {};
  const endCursor = stringField(pageInfo, "endCursor") ?? null;
  const more = pageInfo["hasNextPage"];
  return { nodes, endCursor, hasNextPage: typeof more === "boolean" ? more : undefined };
}

function upsertWizIssues(
  ctx: SyncContext,
  creds: WizCreds,
  nodes: readonly unknown[],
  now: number,
): number {
  return upsertMapped(ctx, nodes, (node) =>
    mapWizIssueToItem(node, { apiBaseUrl: creds.apiUrl, syncedAt: now }),
  );
}

interface Walk {
  readonly bytes: number;
  readonly upserted: number;
  /** The page cap was reached with more to read. */
  readonly truncated: boolean;
}

/** Every page of the issues with these statuses, up to the cap. A page that fails throws; earlier pages stay indexed. */
async function walkIssues(
  ctx: SyncContext,
  creds: WizCreds,
  token: string,
  status: readonly string[],
  now: number,
): Promise<Walk> {
  let bytes = 0;
  let upserted = 0;
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES_PER_CYCLE; page += 1) {
    const answer = await wizGraphql(ctx, creds, token, {
      first: PAGE_SIZE,
      after,
      filterBy: { status },
    });
    bytes += answer.bytes;
    const { nodes, endCursor, hasNextPage } = extractIssueNodes(answer.data);
    upserted += upsertWizIssues(ctx, creds, nodes, now);
    if (hasNextPage === undefined) {
      throw new Error("wiz: a page of issues does not say whether more follow");
    }
    if (!hasNextPage) return { bytes, upserted, truncated: false };
    if (endCursor === null) throw new Error("wiz: a page of issues names no next page");
    after = endCursor;
  }
  return { bytes, upserted, truncated: true };
}

function truncationOf(open: Walk, closed: Walk): { truncated?: string } {
  if (open.truncated) return { truncated: "wiz_open_cap" };
  return closed.truncated ? { truncated: "wiz_closed_cap" } : {};
}

export function createWizSyncable(options: WizSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureWizMcpRunning();
      const creds = await loadWizCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }
      const login = await fetchAccessToken(ctx, creds);
      const now = Date.now();
      const open = await walkIssues(ctx, creds, login.token, OPEN_STATUSES, now);
      const closed = await walkIssues(ctx, creds, login.token, CLOSED_STATUSES, now);
      return {
        ...syncPassCursorSuccess(
          t0,
          login.bytes + open.bytes + closed.bytes,
          encodeCursor({ pass: 1, openTruncated: open.truncated }),
          open.upserted + closed.upserted,
        ),
        ...truncationOf(open, closed),
      };
    },
  };
}
