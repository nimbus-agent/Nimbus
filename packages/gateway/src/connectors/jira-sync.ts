import { itemPrimaryKey } from "../index/item-store.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import {
  FETCH_ONE_TIMEOUT_MS,
  type FetchOneResult,
  RateLimitError,
  retryAfterDateFromHeader,
  type Syncable,
  type SyncContext,
  type SyncResult,
  syncNoopResult,
  UnauthenticatedError,
} from "../sync/types.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  applySnapshot,
  type SnapshotFetch,
  snapshotDue,
  snapshotIntervalMs,
} from "./_lib/work-snapshot-run.ts";
import {
  asRecord,
  basicAuthHeader,
  normalizeAtlassianSiteBaseUrl,
  stringField,
} from "./atlassian-api-sync-helpers.ts";
import { readConnectorSecret } from "./connector-vault.ts";
import { fetchOneMissForResponse } from "./fetch-miss-reason.ts";
import {
  JSM_ALERT_MAX_OPEN_IDS,
  JSM_ALERT_REFRESH_INTERVAL_MS,
  type JsmAlertCursorFields,
  runJsmAlerts,
} from "./jsm-alerts.ts";
import { type JsmCursorFields, runJsmOncall } from "./jsm-oncall.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { ONCALL_REFRESH_INTERVAL_MS } from "./oncall-shift-items.ts";
import { msFromIso, normalizeJiraStatusCategory, TICKET_META_VERSION } from "./ticket-depth.ts";

const SERVICE_ID = "jira";
const CURSOR_PREFIX = "nimbus-jra1:";

/**
 * `snapAt`: epoch ms of the last "my open work" snapshot ATTEMPT (success or failure). The on-call keys
 * (`ocAt`, `ocUntil`, `cid`, `cidSite`, see `jsm-oncall.ts`) are the JSM Operations refresh's pacing and
 * cached cloud id. The alert keys (`alAt`, `alUntil`, `alOpen`, see `jsm-alerts.ts`) are the alert pass's pacing
 * (last ATTEMPT, backoff) and the ids seen open at its last complete pass.
 */
type JiraSyncCursorV1 = { v: 1; floorJql: string | null; snapAt?: number } & JsmCursorFields &
  JsmAlertCursorFields;

function encodeCursor(c: JiraSyncCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function decodeCursor(raw: string | null): JiraSyncCursorV1 | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return null;
  }
  if (rec["v"] !== 1) {
    return null;
  }
  const fj = rec["floorJql"];
  if (fj !== null && fj !== undefined && typeof fj !== "string") {
    return null;
  }
  const snapAt = rec["snapAt"];
  return {
    v: 1,
    floorJql: typeof fj === "string" ? fj : null,
    ...(typeof snapAt === "number" && Number.isFinite(snapAt) ? { snapAt } : {}),
    ...decodeOncallFields(rec),
    ...decodeAlertFields(rec),
  };
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function decodeOncallFields(rec: Record<string, unknown>): JsmCursorFields {
  const ocAt = finiteNumber(rec["ocAt"]);
  const ocUntil = finiteNumber(rec["ocUntil"]);
  const cid = rec["cid"];
  const cidSite = rec["cidSite"];
  return {
    ...(ocAt === undefined ? {} : { ocAt }),
    ...(ocUntil === undefined ? {} : { ocUntil }),
    ...(typeof cid === "string" && typeof cidSite === "string" ? { cid, cidSite } : {}),
  };
}

function decodeAlertFields(rec: Record<string, unknown>): JsmAlertCursorFields {
  const alAt = finiteNumber(rec["alAt"]);
  const alUntil = finiteNumber(rec["alUntil"]);
  const open = rec["alOpen"];
  const alOpen = Array.isArray(open)
    ? open.filter((x): x is string => typeof x === "string").slice(0, JSM_ALERT_MAX_OPEN_IDS)
    : undefined;
  return {
    ...(alAt === undefined ? {} : { alAt }),
    ...(alUntil === undefined ? {} : { alUntil }),
    ...(alOpen === undefined ? {} : { alOpen }),
  };
}

/** Only the on-call keys of a cursor-shaped object: the cursor rewrite must never inherit its other keys. */
function pickOncallFields(f: JsmCursorFields): JsmCursorFields {
  return {
    ...(f.ocAt === undefined ? {} : { ocAt: f.ocAt }),
    ...(f.ocUntil === undefined ? {} : { ocUntil: f.ocUntil }),
    ...(f.cid === undefined || f.cidSite === undefined ? {} : { cid: f.cid, cidSite: f.cidSite }),
  };
}

/** Only the alert keys of a cursor-shaped object. */
function pickAlertFields(f: JsmAlertCursorFields): JsmAlertCursorFields {
  return {
    ...(f.alAt === undefined ? {} : { alAt: f.alAt }),
    ...(f.alUntil === undefined ? {} : { alUntil: f.alUntil }),
    ...(f.alOpen === undefined ? {} : { alOpen: f.alOpen }),
  };
}

function isoToJqlExclusiveFloor(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) {
    return "1970/01/01 00:00";
  }
  d.setUTCSeconds(d.getUTCSeconds() + 1);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${String(y)}/${mo}/${da} ${h}:${mi}`;
}

function maxIso(a: string, b: string): string {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * Full (untruncated) issue description text. Jira's `fields.description` is
 * either a plain string (classic REST v2 shape) or an Atlassian Document
 * Format object (REST v3); either way the caller passes the result through as
 * `body:`, so the store's own `clampBody`/`bodyCapForItemType` — not this
 * function — is the single place that applies a length cap.
 */
function descriptionText(fields: Record<string, unknown>): string {
  const d = fields["description"];
  if (d === null || d === undefined) {
    return "";
  }
  if (typeof d === "string") {
    return d;
  }
  try {
    return JSON.stringify(d);
  } catch {
    return "";
  }
}

/**
 * `POST /rest/api/3/search/jql` (the enhanced JQL search; the old `/rest/api/3/search` answers
 * 410 Gone). It pages by `nextPageToken`, null on the last page, and has no `startAt` or `total`.
 */
type SearchEnvelope = {
  issues?: ReadonlyArray<Record<string, unknown>>;
  nextPageToken?: string | null;
  isLast?: boolean;
};

type JiraVaultCreds = { token: string; email: string; baseUrl: string };

async function loadJiraVaultCreds(ctx: SyncContext): Promise<JiraVaultCreds | null> {
  const token = await ctx.getSecret("api_token");
  const email = await ctx.getSecret("email");
  const baseRaw = await ctx.getSecret("base_url");
  if (
    token === null ||
    token === "" ||
    email === null ||
    email === "" ||
    baseRaw === null ||
    baseRaw === ""
  ) {
    return null;
  }
  const baseUrl = normalizeAtlassianSiteBaseUrl(baseRaw);
  if (baseUrl === "") {
    return null;
  }
  return { token, email, baseUrl };
}

/**
 * Just the normalized `jira.base_url`, independent of the `email`/`api_token` credentials
 * `loadJiraVaultCreds` also requires. `sync/targeted-fetch.ts`'s pre-dispatch `urlIsSupported`
 * check (via `jiraFetchOneUrlIsSupported` below) needs ONLY this to decide whether `fetchOneIssue`
 * would accept a request's base — reading the other two secrets there too would be pointless
 * Vault traffic on every targeted-fetch request that never reaches `fetchOne`.
 */
export async function jiraConfiguredBaseUrl(vault: NimbusVault): Promise<string | null> {
  const baseRaw = await readConnectorSecret(vault, "jira", "base_url");
  if (baseRaw === null || baseRaw === "") {
    return null;
  }
  const baseUrl = normalizeAtlassianSiteBaseUrl(baseRaw);
  return baseUrl === "" ? null : baseUrl;
}

/**
 * Whether `basePath` (the configured base URL's `pathname`) is a genuine prefix of
 * `requestPath` — `/jira` matches `/jira` and `/jira/browse/ENG-1`, but never `/jiraxyz`. A root
 * base (`/`, the common no-context-path case) imposes no constraint: every request path is under
 * it.
 */
function pathIsUnderBase(basePath: string, requestPath: string): boolean {
  const trimmed = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  if (trimmed === "") {
    return true;
  }
  return requestPath === trimmed || requestPath.startsWith(`${trimmed}/`);
}

/**
 * Whether `url` — the caller's targeted-fetch request — actually belongs to the Jira instance
 * `configuredBaseUrl` (the normalized, Vault-configured `jira.base_url`) names: scheme, host,
 * port AND path prefix must all agree.
 *
 * The host boundary (`sync/fetch-host-boundary.ts`) proves only that the request's HOST is
 * claimed by Jira; it says nothing about scheme, port, or a context path
 * (`https://acme.atlassian.net/jira`). Without this check, a caller `/browse/` URL whose spelling
 * merely diverges from the configured base — most concretely, a context path the caller's URL
 * omits — would still dispatch, and `jiraIndexOneIssue` would write `resolve_key` under the
 * CONFIGURED base rather than the CALLER's URL: a stored key the caller's own link can never
 * resolve again, so a resolve-then-fetch client loops forever.
 *
 * Both sides are re-parsed with `new URL()` (never compared as raw strings) so a spelling variant
 * that collapses to the same origin under URL normalization — an explicit default port, a
 * trailing slash — is accepted rather than treated as a mismatch; in practice this rarely matters
 * for the port/slash cases specifically, since `index/item-store.ts`'s `upsertIndexedItemForSync`
 * already canonicalizes `resolve_key` through the same `new URL()`-based `canonicalizeUrl` at the
 * write chokepoint, but a context-path mismatch is a genuine path difference `canonicalizeUrl`
 * cannot and does not paper over.
 */
export function jiraUrlMatchesConfiguredBase(url: string, configuredBaseUrl: string): boolean {
  let base: URL;
  let requested: URL;
  try {
    base = new URL(configuredBaseUrl);
    requested = new URL(url);
  } catch {
    return false;
  }
  if (base.protocol !== requested.protocol || base.host !== requested.host) {
    return false;
  }
  return pathIsUnderBase(base.pathname, requested.pathname);
}

/** `historyFloorMs` (epoch ms) as a JQL-comparable `yyyy/MM/dd HH:mm` literal. */
function jqlFloorFromMs(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${String(y)}/${mo}/${da} ${h}:${mi}`;
}

/**
 * Honors `SyncContext.historyFloorMs` (opt-in, see `sync/types.ts`) on a COLD
 * START only — an existing cursor is always more recent.
 */
function jiraJqlFromCursor(
  prev: JiraSyncCursorV1 | null,
  initialSyncDepthDays: number,
  historyFloorMs: number | undefined,
): string {
  const hasFloor = prev?.floorJql !== null && prev?.floorJql !== undefined && prev.floorJql !== "";
  let jqlBase: string;
  if (hasFloor) {
    jqlBase = `updated > "${prev.floorJql}"`;
  } else if (historyFloorMs !== undefined && Number.isFinite(historyFloorMs)) {
    jqlBase = `updated >= "${jqlFloorFromMs(historyFloorMs)}"`;
  } else {
    jqlBase = `updated >= -${String(initialSyncDepthDays)}d`;
  }
  return `${jqlBase} ORDER BY updated ASC`;
}

type JiraSearchPage = {
  issues: ReadonlyArray<Record<string, unknown>>;
  /** The token for the next page, or undefined when this page is the last. */
  next: string | undefined;
  text: string;
};

async function jiraFetchSearchPage(p: {
  ctx: SyncContext;
  creds: JiraVaultCreds;
  jql: string;
  /** Absent for the first page. */
  nextPageToken?: string;
  pageSize: number;
  /** Bounds the request and its body read; the incremental search passes none. */
  signal?: AbortSignal;
}): Promise<JiraSearchPage> {
  const { ctx, creds, jql, nextPageToken, pageSize, signal } = p;
  const body = JSON.stringify({
    jql,
    ...(nextPageToken === undefined ? {} : { nextPageToken }),
    maxResults: pageSize,
    fields: [
      "summary",
      "description",
      "updated",
      "issuetype",
      "status",
      "creator",
      "created",
      "resolutiondate",
      "parent",
      "duedate",
    ],
  });
  const res = await fetch(`${creds.baseUrl}/rest/api/3/search/jql`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: basicAuthHeader(creds.email, creds.token),
    },
    body,
    ...(signal === undefined ? {} : { signal }),
  });
  const text = await res.text();

  if (res.status === 429) {
    const retryAt = retryAfterDateFromHeader(res.headers.get("retry-after"), 60);
    const ms = Math.max(1000, retryAt.getTime() - Date.now());
    ctx.rateLimiter.penalise("jira", ms);
    throw new RateLimitError(retryAt, "Jira sync: rate limited");
  }
  if (res.status === 401 || res.status === 403) {
    throw new UnauthenticatedError(`Jira sync HTTP ${String(res.status)}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`Jira sync HTTP ${String(res.status)}: ${text.slice(0, 200)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Jira sync: invalid JSON");
  }
  const envelope = asRecord(parsed) as SearchEnvelope | undefined;
  const issues = envelope?.issues;
  if (issues === undefined || !Array.isArray(issues)) {
    throw new Error("Jira sync: missing issues array");
  }
  const token = envelope?.nextPageToken;
  const next =
    envelope?.isLast === true || typeof token !== "string" || token === "" ? undefined : token;
  return { issues, next, text };
}

function resolveJiraIssueAuthorId(
  ctx: SyncContext,
  accountId: string | undefined,
  creatorEmail: string | undefined,
  creatorName: string | undefined,
): string | null {
  if (accountId === undefined || accountId === "") {
    return null;
  }
  if (creatorEmail !== undefined && creatorEmail !== "") {
    return ctx.resolvePerson({
      jiraAccountId: accountId,
      canonicalEmail: creatorEmail,
      displayName: creatorName ?? creatorEmail,
    });
  }
  return ctx.resolvePerson({
    jiraAccountId: accountId,
    displayName: creatorName ?? accountId,
  });
}

function jiraIssueDerivedFromFields(
  fields: Record<string, unknown> | undefined,
  key: string,
  syncTime: number,
  maxUpdatedIso: { value: string },
): {
  summary: string;
  modified: number;
  bodyPrev: string;
  accountId: string | undefined;
  creatorEmail: string | undefined;
  creatorName: string | undefined;
} {
  let summary = key;
  if (fields !== undefined) {
    summary = stringField(fields, "summary") ?? key;
  }
  const updatedRaw = fields === undefined ? undefined : stringField(fields, "updated");
  const modified =
    updatedRaw === undefined || updatedRaw === "" ? syncTime : Date.parse(updatedRaw);
  if (updatedRaw !== undefined && updatedRaw !== "") {
    maxUpdatedIso.value =
      maxUpdatedIso.value === "" ? updatedRaw : maxIso(maxUpdatedIso.value, updatedRaw);
  }
  const bodyPrev = fields === undefined ? "" : descriptionText(fields);
  const creator = fields === undefined ? undefined : asRecord(fields["creator"]);
  return {
    summary,
    modified,
    bodyPrev,
    accountId: creator === undefined ? undefined : stringField(creator, "accountId"),
    creatorEmail: creator === undefined ? undefined : stringField(creator, "emailAddress"),
    creatorName: creator === undefined ? undefined : stringField(creator, "displayName"),
  };
}

/**
 * The shared ticket-depth metadata contract (see
 * `git show e4828bcd:docs/superpowers/specs/2026-08-07-ticket-depth-jira-linear-design.md`).
 * Linear's mapper writes the SAME key names, so no consumer branches on
 * service. A field the API did not supply omits its key entirely.
 */
/**
 * `stringField` on a NESTED record (`fields.issuetype.name`), or `undefined`
 * when either level is missing.
 */
function nestedStringField(
  fields: Record<string, unknown>,
  outerKey: string,
  innerKey: string,
): string | undefined {
  const outer = asRecord(fields[outerKey]);
  return outer === undefined ? undefined : stringField(outer, innerKey);
}

/**
 * Assign only when there is something to say.
 *
 * These two exist because `jiraDepthMetadata` repeated the same
 * `if (v !== undefined && v !== "")` guard eight times, which is what pushed it
 * past the cognitive-complexity threshold (Sonar S3776, scored 17). The
 * distinction between them is real and not cosmetic: an empty STRING is Jira
 * saying "this field exists and is blank", which carries no information and
 * must not be indexed as though it did — whereas a numeric 0 from `msFromIso`
 * is a genuine epoch timestamp and must be kept.
 */
function putIfNonEmpty(meta: Record<string, unknown>, key: string, v: string | undefined): void {
  if (v !== undefined && v !== "") {
    meta[key] = v;
  }
}

function putIfDefined(meta: Record<string, unknown>, key: string, v: number | undefined): void {
  if (v !== undefined) {
    meta[key] = v;
  }
}

function jiraDepthMetadata(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  const meta: Record<string, unknown> = { meta_v: TICKET_META_VERSION };
  if (fields === undefined) {
    meta["status_category"] = normalizeJiraStatusCategory(undefined);
    return meta;
  }

  putIfNonEmpty(meta, "issue_type", nestedStringField(fields, "issuetype", "name"));
  putIfNonEmpty(meta, "status", nestedStringField(fields, "status", "name"));

  const status = asRecord(fields["status"]);
  const category = status === undefined ? undefined : asRecord(status["statusCategory"]);
  const rawKey = category === undefined ? undefined : stringField(category, "key");
  putIfNonEmpty(meta, "status_category_raw", rawKey);
  // Unconditional, unlike every other field here: a normalized category is
  // always derivable (`unknown` when the raw key is absent or unrecognised),
  // and a consumer branching on it must never have to handle it being missing.
  meta["status_category"] = normalizeJiraStatusCategory(rawKey);

  putIfDefined(meta, "created_at_ms", msFromIso(stringField(fields, "created")));
  putIfDefined(meta, "resolved_at_ms", msFromIso(stringField(fields, "resolutiondate")));
  putIfDefined(meta, "due_at_ms", msFromIso(stringField(fields, "duedate")));

  // Populated on team-managed projects only. Classic company-managed projects
  // express epic membership through a per-instance `customfield_100xx`, which
  // this connector deliberately does not chase — `parent_key` is simply absent
  // there, and epics stay identifiable via `issue_type`.
  putIfNonEmpty(meta, "parent_key", nestedStringField(fields, "parent", "key"));

  return meta;
}

function jiraIndexOneIssue(p: {
  ctx: SyncContext;
  issue: Record<string, unknown>;
  syncTime: number;
  baseUrl: string;
  maxUpdatedIso: { value: string };
}): boolean {
  return jiraIndexIssueKey(p) !== undefined;
}

/** Indexes one issue and returns its key, or `undefined` when the row has no usable key. */
function jiraIndexIssueKey(p: {
  ctx: SyncContext;
  issue: Record<string, unknown>;
  syncTime: number;
  baseUrl: string;
  maxUpdatedIso: { value: string };
}): string | undefined {
  const { ctx, issue: row, syncTime, baseUrl, maxUpdatedIso } = p;
  const key = stringField(row, "key");
  const id = stringField(row, "id");
  if (key === undefined || key === "") {
    return undefined;
  }
  const fields = asRecord(row["fields"]);
  const d = jiraIssueDerivedFromFields(fields, key, syncTime, maxUpdatedIso);
  const browseUrl = `${baseUrl}/browse/${key}`;
  const authorId = resolveJiraIssueAuthorId(ctx, d.accountId, d.creatorEmail, d.creatorName);
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "issue",
    externalId: key,
    title: d.summary.length > 512 ? d.summary.slice(0, 512) : d.summary,
    body: d.bodyPrev,
    url: browseUrl,
    canonicalUrl: browseUrl,
    modifiedAt: Number.isFinite(d.modified) ? d.modified : syncTime,
    authorId,
    metadata: { jiraId: id ?? key, key, ...jiraDepthMetadata(fields) },
    pinned: false,
    syncedAt: syncTime,
  });
  return key;
}

/**
 * The token to fetch next, or undefined to stop: on an empty page, on the last page, and on a
 * token equal to the one just used, which would otherwise page forever.
 */
function jiraNextPageToken(
  page: Pick<JiraSearchPage, "issues" | "next">,
  used: string | undefined,
): string | undefined {
  if (page.issues.length === 0 || page.next === used) {
    return undefined;
  }
  return page.next;
}

/**
 * `<base>/browse/<KEY>-<N>` — emitted by both Cloud and Server/DC.
 *
 * Anchored at both ends and every quantifier bounded: the caller-supplied URL feeds an API path.
 *
 * KNOWN BOUND: a Jira Server/Data Center instance mounted under a context path (a common
 * self-hosted deployment shape, e.g. `https://jira.acme.com/jira/browse/ABC-1`) can never match
 * this regex — `[^/]+` stops at the first `/` after the host, so the path must start with
 * `/browse/` directly. Such a URL is `unsupported_url` here, same as the board-deep-link bound
 * documented on `jiraKeyFromUrl` below: declining is free (zero network calls), so this is a
 * capability gap, not a correctness bug, but a context-pathed Jira Server cannot be
 * targeted-fetched by ANY URL shape today.
 */
export const JIRA_BROWSE_URL_RE = /^https?:\/\/[^/]+\/browse\/([A-Z][A-Z0-9_]{0,50}-\d{1,10})$/;

/**
 * A board/backlog deep link carrying `selectedIssue=<KEY>-<N>` in the query string. Deliberately
 * bounded on purpose: Jira's other shapes (agile boards, `/projects/X/issues/...`) vary too much
 * across Cloud and Server to support blind, and `unsupported_url` is what declining them is for —
 * this function does not guess a key from an arbitrary path.
 */
const JIRA_SELECTED_ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,50}-\d{1,10}$/;

/**
 * Extracts an issue key from either supported shape, or returns `null` for anything else
 * (including an unparseable URL or a non-http(s) scheme).
 */
function jiraKeyFromUrl(url: string): string | null {
  const browseMatch = JIRA_BROWSE_URL_RE.exec(url);
  if (browseMatch !== null) {
    return browseMatch[1] as string;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const selected = parsed.searchParams.get("selectedIssue");
  if (selected !== null && JIRA_SELECTED_ISSUE_KEY_RE.test(selected)) {
    // KNOWN BOUND: `jiraIndexOneIssue` always writes `resolve_key` as the issue's canonical
    // `<base>/browse/<KEY>` URL (see its `browseUrl` construction), never this board/backlog deep
    // link — that's intentional, since the `/browse/` URL is the durable, shareable identity for
    // the issue and this board URL is one of arbitrarily many deep links that can point at it. It
    // does mean a fetch initiated from THIS board URL indexes the issue under a DIFFERENT key, so
    // re-opening a resolve-by-URL panel on the same board URL will miss again and re-fetch rather
    // than resolve on the first try — bounded by the connector's rate limiter, but not the
    // one-shot fix a `/browse/` link gets. Do not "fix" this by writing the board URL as the
    // resolve key instead: that would make the row unresolvable from its own canonical link.
    return selected;
  }
  return null;
}

/**
 * Whether `jiraKeyFromUrl` accepts `url` — i.e. whether `fetchOne` would make an outbound request
 * for it. `sync/targeted-fetch.ts` calls this BEFORE appending an egress row, so a URL shape
 * `fetchOne` would decline (e.g. a board deep link with no `selectedIssue`, or a context-pathed
 * Jira Server URL) never ledgers an `authorized` row for a call that provably never left the
 * machine (I29 Critical 2).
 *
 * `configuredBaseUrl` — when the caller has one to give (assemble.ts's dispatcher fetches it
 * fresh, same as the host map, never cached) — additionally runs `jiraUrlMatchesConfiguredBase`,
 * so this predicate stays in lockstep with `fetchOneIssue`'s own base-URL check below: a URL
 * `fetchOneIssue` will reject for a base mismatch must ALSO be declined here, or the egress
 * append above would over-claim for a call that never reaches the network. Omitting it (the
 * argument is optional) falls back to the shape-only check — never a mismatch beyond what
 * `jiraKeyFromUrl` already catches.
 */
export function jiraFetchOneUrlIsSupported(
  url: string,
  configuredBaseUrl?: string | null,
): boolean {
  if (jiraKeyFromUrl(url) === null) {
    return false;
  }
  if (configuredBaseUrl === undefined || configuredBaseUrl === null) {
    return true;
  }
  return jiraUrlMatchesConfiguredBase(url, configuredBaseUrl);
}

/**
 * Fetch and index ONE Jira issue by its web URL. See `Syncable.fetchOne` for the contract: no
 * rate-limiter call, no egress append, no host-boundary check — those belong to the orchestrator
 * that calls this. This function's job is parse → call → map → upsert → return.
 */
async function fetchOneIssue(ctx: SyncContext, url: string): Promise<FetchOneResult> {
  const requestedKey = jiraKeyFromUrl(url);
  if (requestedKey === null) {
    return { status: "unsupported_url" };
  }
  const creds = await loadJiraVaultCreds(ctx);
  if (creds === null) {
    return { status: "not_found", reason: "no_credential" };
  }
  // The host boundary (`sync/fetch-host-boundary.ts`) proves only that `url`'s HOST is claimed by
  // Jira — it does not check scheme, port, or a context path. A caller URL whose spelling
  // diverges from the CONFIGURED base (chiefly: the base has a context path the caller's URL
  // omits) must be rejected here, before any outbound request — dispatching anyway would write
  // `resolve_key` under the configured base, a key the caller's own URL could never resolve
  // again.
  if (!jiraUrlMatchesConfiguredBase(url, creds.baseUrl)) {
    return { status: "unsupported_url" };
  }
  const detailUrl = `${creds.baseUrl}/rest/api/3/issue/${encodeURIComponent(requestedKey)}`;
  let res: Response;
  try {
    res = await fetch(detailUrl, {
      headers: {
        Accept: "application/json",
        Authorization: basicAuthHeader(creds.email, creds.token),
      },
      // Bounds this single-item fetch so `POST /v1/items/fetch` can never hang on a stalled
      // upstream response (see `FETCH_ONE_TIMEOUT_MS`'s doc comment in `sync/types.ts`). Covers
      // the body read below too — an abort mid-stream rejects `res.text()`, caught by the same
      // handler.
      signal: AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS),
    });
  } catch {
    // A DNS/TLS/connect failure can carry the request URL — which embeds the Vault-stored
    // `base_url` — in its message. Swallow it entirely rather than let it propagate.
    return { status: "not_found", reason: "unreachable" };
  }
  if (!res.ok) {
    return fetchOneMissForResponse(res.status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await res.text()) as unknown;
  } catch {
    return { status: "not_found", reason: "upstream_error" };
  }
  const issue = asRecord(parsed);
  if (issue === undefined) {
    return { status: "not_found", reason: "upstream_error" };
  }
  // The returned itemId MUST reflect the row `jiraIndexOneIssue` actually wrote, which keys off
  // the API response's own `key` field — never the raw regex capture from the caller's URL. A
  // Jira issue can be MOVED between projects, which changes its key; an old `/browse/` link then
  // 200s with the issue's CURRENT key, which can differ from the one in the URL.
  //
  // KNOWN BOUND, same shape as the board-deep-link and context-path bounds documented above: a
  // `/browse/` link to an issue that has since MOVED indexes the issue under its CURRENT key, with
  // `resolve_key` set to the issue's CURRENT canonical URL — never the caller's original (now
  // stale) `/browse/<old-key>` link. This is intentional, not a bug to fix: the row id is derived
  // from the API response's key, so the periodic sync owns this row and would overwrite any
  // caller-URL key with the canonical one on its next pass regardless — storing the old URL would
  // be transient and inconsistent, and the issue's canonical URL has genuinely changed. The
  // consequence is that a resolve-by-URL panel opened on the OLD link keeps missing and
  // re-fetching rather than resolving on the first try — bounded by the connector's rate limiter,
  // but not the one-shot fix an unmoved issue's `/browse/` link gets.
  const returnedKey = stringField(issue, "key");
  if (returnedKey === undefined || returnedKey === "") {
    return { status: "not_found", reason: "upstream_error" };
  }
  // `jiraIndexOneIssue` returns `false` only when the issue object it's handed has no usable
  // `key` — but that's the SAME `issue` object, and the same field, already checked above as
  // `returnedKey`. There is no code path here where it returns `false`.
  jiraIndexOneIssue({
    ctx,
    issue,
    syncTime: Date.now(),
    baseUrl: creds.baseUrl,
    maxUpdatedIso: { value: "" },
  });
  return { status: "indexed", itemId: itemPrimaryKey(SERVICE_ID, returnedKey) };
}

/** The authenticated user's open Jira work, most urgent (earliest due) first. */
export const JIRA_SNAPSHOT_JQL =
  "assignee = currentUser() AND statusCategory != Done ORDER BY duedate ASC";
const JIRA_SNAPSHOT_PAGE_SIZE = 100;
const JIRA_SNAPSHOT_MAX_PAGES = 3;

/**
 * Pages "my open work" (at most 3 x 100) and indexes every member. A failing request throws, which
 * `applySnapshot` turns into a kept snapshot; more than the cap reported is `capped`, not partial.
 */
async function jiraSnapshotAssigned(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  syncTime: number,
  signal: AbortSignal,
): Promise<SnapshotFetch> {
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < JIRA_SNAPSHOT_MAX_PAGES; page += 1) {
    await ctx.rateLimiter.acquire("jira");
    const fetched = await jiraFetchSearchPage({
      ctx,
      creds,
      jql: JIRA_SNAPSHOT_JQL,
      ...(token === undefined ? {} : { nextPageToken: token }),
      pageSize: JIRA_SNAPSHOT_PAGE_SIZE,
      signal,
    });
    const { issues } = fetched;
    ctx.writeBatch(() => {
      for (const issue of issues) {
        const row = asRecord(issue);
        if (row === undefined) continue;
        const key = jiraIndexIssueKey({
          ctx,
          issue: row,
          syncTime,
          baseUrl: creds.baseUrl,
          maxUpdatedIso: { value: "" },
        });
        if (key !== undefined) keys.push(key);
      }
    });
    token = jiraNextPageToken(fetched, token);
    if (token === undefined) {
      return { kind: "complete", externalIds: keys, capped: false };
    }
  }
  // The enhanced search reports no total, so a capped snapshot says only that more exist.
  return { kind: "complete", externalIds: keys, capped: true };
}

export type JiraSyncableOptions = {
  ensureJiraMcpRunning: () => Promise<void>;
  /** `[briefing] snapshot_interval_minutes`, read per sync so an edit applies without a restart. */
  snapshotIntervalMinutes?: () => number;
  /** Deadline of one snapshot attempt; absent is `SNAPSHOT_FETCH_TIMEOUT_MS` (tests inject a short one). */
  snapshotTimeoutMs?: number;
};

/** Runs the snapshot when due; returns the cursor's new `snapAt` (an ATTEMPT, so a failing provider retries once per interval). */
async function jiraSnapshotIfDue(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  prevSnapAt: number | undefined,
  syncTime: number,
  options: JiraSyncableOptions,
): Promise<number | undefined> {
  const now = Date.now();
  const interval = snapshotIntervalMs(options.snapshotIntervalMinutes?.());
  if (!snapshotDue(prevSnapAt ?? null, now, interval)) return prevSnapAt;
  await applySnapshot(
    ctx,
    SERVICE_ID,
    "assigned",
    (signal) => jiraSnapshotAssigned(ctx, creds, syncTime, signal),
    options.snapshotTimeoutMs,
  );
  return now;
}

/**
 * Runs the JSM Operations on-call refresh when due and returns the cursor's on-call fields. Due = never
 * attempted (or the clock moved back) or 15 minutes since the last ATTEMPT, and not inside an `ocUntil`
 * backoff. Never throws: the issue sync that already ran must not fail because this step did.
 */
async function jiraOncallIfDue(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  prev: JsmCursorFields,
): Promise<JsmCursorFields> {
  const now = Date.now();
  // A backoff further out than the 6 h we ever set is a corrupted cursor value and is ignored.
  if (prev.ocUntil !== undefined && prev.ocUntil > now && prev.ocUntil - now <= 6 * 3_600_000) {
    return pickOncallFields(prev);
  }
  if (!snapshotDue(prev.ocAt ?? null, now, ONCALL_REFRESH_INTERVAL_MS)) {
    return pickOncallFields(prev);
  }
  try {
    return (await runJsmOncall(ctx, creds, prev, now)).fields;
  } catch (err) {
    ctx.logger.warn({ serviceId: SERVICE_ID, err }, "jsm oncall refresh failed");
    return { ...pickOncallFields(prev), ocAt: now };
  }
}

/**
 * Runs the JSM Operations ALERT pass when due and returns the cursor's alert fields (and `cid`/`cidSite` when
 * this pass resolved them). Due = never attempted (or the clock moved back) or 5 minutes since the last
 * ATTEMPT, and not inside an `alUntil` backoff. `prev` carries the cloud id the shift pass just resolved in
 * this same run. Never throws: the issue sync that already ran must not fail because this step did.
 */
async function jiraAlertsIfDue(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  prev: JsmCursorFields & JsmAlertCursorFields,
): Promise<JsmCursorFields & JsmAlertCursorFields> {
  const now = Date.now();
  const own = pickAlertFields(prev);
  if (prev.alUntil !== undefined && prev.alUntil > now && prev.alUntil - now <= 6 * 3_600_000) {
    return own;
  }
  if (!snapshotDue(prev.alAt ?? null, now, JSM_ALERT_REFRESH_INTERVAL_MS)) return own;
  try {
    return (await runJsmAlerts(ctx, creds, prev, now)).fields;
  } catch (err) {
    ctx.logger.warn({ serviceId: SERVICE_ID, err }, "jsm alerts refresh failed");
    return { ...own, alAt: now };
  }
}

/** Reads every page of `jql` and indexes each issue; `maxUpdatedIso` is empty when none had an `updated`. A failing request throws. */
async function jiraSyncIssues(
  ctx: SyncContext,
  creds: JiraVaultCreds,
  jql: string,
  syncTime: number,
): Promise<{ upserted: number; bytesTransferred: number; maxUpdatedIso: string }> {
  const maxUpdatedIso = { value: "" };
  let token: string | undefined;
  let upserted = 0;
  let bytesTransferred = 0;
  do {
    const fetched = await jiraFetchSearchPage({
      ctx,
      creds,
      jql,
      ...(token === undefined ? {} : { nextPageToken: token }),
      pageSize: 50,
    });
    bytesTransferred += fetched.text.length;
    for (const issue of fetched.issues) {
      const row = asRecord(issue);
      if (row === undefined) continue;
      const { baseUrl } = creds;
      if (jiraIndexOneIssue({ ctx, issue: row, syncTime, baseUrl, maxUpdatedIso })) upserted += 1;
    }
    token = jiraNextPageToken(fetched, token);
  } while (token !== undefined);
  return { upserted, bytesTransferred, maxUpdatedIso: maxUpdatedIso.value };
}

export function createJiraSyncable(options: JiraSyncableOptions): Syncable {
  const initialSyncDepthDays = 30;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 60 * 1000,
    initialSyncDepthDays,
    fetchOne: fetchOneIssue,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureJiraMcpRunning();
      const creds = await loadJiraVaultCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }

      const prev = decodeCursor(cursor);
      const jql = jiraJqlFromCursor(prev, initialSyncDepthDays, ctx.historyFloorMs);

      await ctx.rateLimiter.acquire("jira");

      const syncTime = Date.now();
      const pass = await jiraSyncIssues(ctx, creds, jql, syncTime);

      const nextFloor =
        pass.maxUpdatedIso === ""
          ? (prev?.floorJql ?? null)
          : isoToJqlExclusiveFloor(pass.maxUpdatedIso);
      const snapAt = await jiraSnapshotIfDue(ctx, creds, prev?.snapAt, syncTime, options);
      const oncall = await jiraOncallIfDue(ctx, creds, prev ?? {});
      // The alert pass reuses a cloud id the shift pass resolved in this run, and owns only its own keys.
      const alerts = await jiraAlertsIfDue(ctx, creds, { ...prev, ...oncall });
      const nextCursor = encodeCursor({
        v: 1,
        floorJql: nextFloor,
        ...(snapAt === undefined ? {} : { snapAt }),
        ...oncall,
        ...alerts,
      });

      return syncPassCursorSuccess(t0, pass.bytesTransferred, nextCursor, pass.upserted);
    },
  };
}
