import { pickIntField, pickStringArray } from "./_lib/field-helpers.ts";
import type { MappedRow } from "./mapped-row.ts";
import { asRecord, stringField } from "./unknown-record.ts";

type Severity = "critical" | "high" | "medium" | "low" | "info";
const SEVERITIES: ReadonlySet<string> = new Set(["critical", "high", "medium", "low", "info"]);

type Confidence = "high" | "medium" | "low";
const CONFIDENCES: ReadonlySet<string> = new Set(["high", "medium", "low"]);

/**
 * The findings API's documented `triage_state` values, plus the older `triaged` and `muted`, kept so an
 * item synced before them still maps. A value outside the set maps to null.
 */
type TriageState =
  | "untriaged"
  | "ignored"
  | "reopened"
  | "reviewing"
  | "fixing"
  | "provisionally_ignored"
  | "triaged"
  | "muted";
const TRIAGE_STATES: ReadonlySet<string> = new Set([
  "untriaged",
  "ignored",
  "reopened",
  "reviewing",
  "fixing",
  "provisionally_ignored",
  "triaged",
  "muted",
]);

/** The findings API's documented `status` values, plus the older `removed`. */
type FindingStatus =
  | "open"
  | "fixed"
  | "ignored"
  | "reviewing"
  | "fixing"
  | "provisionally_ignored"
  | "removed";
const STATUSES: ReadonlySet<string> = new Set([
  "open",
  "fixed",
  "ignored",
  "reviewing",
  "fixing",
  "provisionally_ignored",
  "removed",
]);

/** The sync reads SAST findings only (`issue_type=sast`); SCA findings are a stated bound. */
const ISSUE_TYPE = "sast";

export interface SemgrepMappingContext {
  readonly deploymentSlug: string;
  readonly syncedAt: number;
}

export type SemgrepMappedRow = MappedRow<"semgrep", "finding", string>;

export function findingUrl(deploymentSlug: string, findingId: string): string {
  return `https://semgrep.dev/orgs/${encodeURIComponent(deploymentSlug)}/findings/${encodeURIComponent(findingId)}`;
}

function lowerEnum<T extends string>(value: unknown, set: ReadonlySet<string>): T | null {
  if (typeof value !== "string") {
    return null;
  }
  const lc = value.toLowerCase();
  return set.has(lc) ? (lc as T) : null;
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Semgrep's finding `id` (an int64, sent as a JSON number) as a safe positive integer, from a number or
 * a digit string; anything else is null. This is the id a triage call takes.
 */
function semgrepFindingId(value: unknown): number | null {
  let n: number | null = null;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && /^\d+$/.test(value)) n = Number(value);
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * The item's external id. A string `id`, else `syntactic_id`, as before the numeric id was read, so no
 * indexed item is orphaned; a finding with neither is keyed by its numeric id as a decimal string.
 */
function findingIdFrom(row: Record<string, unknown>, findingId: number | null): string | undefined {
  return (
    stringField(row, "id") ??
    stringField(row, "syntactic_id") ??
    (findingId === null ? undefined : String(findingId))
  );
}

export function mapSemgrepFindingToItem(
  raw: unknown,
  ctx: SemgrepMappingContext,
): SemgrepMappedRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }
  const findingId = semgrepFindingId(row["id"]);
  const id = findingIdFrom(row, findingId);
  if (id === undefined || id === "") {
    return null;
  }

  const ruleName = stringField(row, "rule_name") ?? id;
  const ruleMessage = stringField(row, "rule_message") ?? ruleName;
  const severity = lowerEnum<Severity>(row["severity"], SEVERITIES);
  const confidence = lowerEnum<Confidence>(row["confidence"], CONFIDENCES);
  const triageState = lowerEnum<TriageState>(row["triage_state"], TRIAGE_STATES);
  const status = lowerEnum<FindingStatus>(row["status"], STATUSES);
  const categories = pickStringArray(row["categories"]);

  const location = asRecord(row["location"]) ?? {};
  const filePath = stringField(location, "file_path") ?? null;
  const line = pickIntField(location, "line");
  const endLine = pickIntField(location, "end_line");
  const column = pickIntField(location, "column");

  const repository = asRecord(row["repository"]) ?? {};
  const repoName = stringField(repository, "name") ?? null;
  const repoUrl = stringField(repository, "url") ?? null;

  const branch = stringField(row, "ref") ?? stringField(row, "found_in_branch") ?? null;
  const lineOfCodeUrl = stringField(row, "line_of_code_url") ?? null;
  const createdAt = stringField(row, "created_at") ?? null;
  const relevantSince = stringField(row, "relevant_since") ?? null;
  const modifiedAt = parseIsoMs(relevantSince) ?? parseIsoMs(createdAt) ?? ctx.syncedAt;

  const canonicalUrl = findingUrl(ctx.deploymentSlug, id);

  const metadata: Record<string, unknown> = {
    finding_id: findingId,
    issue_type: ISSUE_TYPE,
    severity,
    confidence,
    rule_name: ruleName,
    rule_message: ruleMessage,
    categories,
    file_path: filePath,
    line,
    end_line: endLine,
    column,
    repository: repoName,
    repository_url: repoUrl,
    branch,
    triage_state: triageState,
    status,
    deployment_slug: ctx.deploymentSlug,
    created_at: createdAt,
    relevant_since: relevantSince,
    line_of_code_url: lineOfCodeUrl,
  };

  return {
    service: "semgrep",
    type: "finding",
    externalId: id,
    title: ruleMessage,
    bodyPreview: ruleMessage,
    url: lineOfCodeUrl ?? canonicalUrl,
    canonicalUrl,
    modifiedAt,
    metadata,
    syncedAt: ctx.syncedAt,
  };
}
