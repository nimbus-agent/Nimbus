// How one Jira issue becomes an indexed row.

import type { SyncContext } from "../../sync/types.ts";
import { asRecord, stringField } from "../atlassian-api-sync-helpers.ts";
import { msFromIso, normalizeJiraStatusCategory, TICKET_META_VERSION } from "../ticket-depth.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "jira";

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

export function jiraIndexOneIssue(p: {
  ctx: SyncContext;
  issue: Record<string, unknown>;
  syncTime: number;
  baseUrl: string;
  maxUpdatedIso: { value: string };
}): boolean {
  return jiraIndexIssueKey(p) !== undefined;
}

/** Indexes one issue and returns its key, or `undefined` when the row has no usable key. */
export function jiraIndexIssueKey(p: {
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
