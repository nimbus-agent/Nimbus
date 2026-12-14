import type { MappedRow } from "./mapped-row.ts";
import { asRecord } from "./unknown-record.ts";

/*
 * GitGuardian incident -> index row. The index guard of the connector: every metadata value is BUILT
 * from a named field, nothing is spread or passed through, so a field GitGuardian adds later never
 * reaches the index. A secret value, a partial match or a hash of one (`secret_hash`, `hmsl_hash`,
 * `secret_id`, `matches`, `share_url`) is never read. The MCP server's own allow-list guards the model's
 * tool calls; this one guards the index (slice 4, G1/G2).
 */

const MAX_DEFAULT = 256;
const MAX_NAME = 200;
const MAX_LONG = 1024;

export type GitguardianIncidentRow = MappedRow<"gitguardian", "secret_incident">;

/** The seven occurrence fields kept per incident (G2/G4), each `string | null`. */
export interface GitguardianOccurrenceFields {
  readonly source_type: string | null;
  readonly source_full_name: string | null;
  readonly source_url: string | null;
  readonly file_path: string | null;
  readonly commit_sha: string | null;
  readonly occurrence_url: string | null;
  readonly occurrence_date: string | null;
}

export interface GitguardianMappingContext {
  readonly syncedAt: number;
  /** The normalized API base, e.g. `https://api.gitguardian.com/v1`; used only for the dashboard host rule. */
  readonly apiBase: string;
  readonly occurrence: GitguardianOccurrenceFields | null;
  /** The `occurrences_count` at which `occurrence` was last fetched successfully, or null when never. */
  readonly occurrenceSyncedCount: number | null;
}

function text(v: unknown, max: number = MAX_DEFAULT): string | null {
  return typeof v === "string" ? v.slice(0, max) : null;
}

function nonEmptyText(v: unknown, max: number): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.slice(0, max) : null;
}

function intOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

function boolOrNull(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

function parseMs(v: unknown): number | null {
  if (typeof v !== "string" || v === "") {
    return null;
  }
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/** The SaaS API hosts serve the dashboard from a sibling host; any other (self-hosted) API host serves both. */
function dashboardHost(apiHost: string): string {
  if (apiHost === "api.gitguardian.com") {
    return "dashboard.gitguardian.com";
  }
  if (apiHost === "api.eu1.gitguardian.com") {
    return "dashboard.eu1.gitguardian.com";
  }
  return apiHost;
}

/** The string only when it fits the cap whole: a truncated link is never kept. */
function untruncatedUrl(v: unknown): string | null {
  return typeof v === "string" && v.length <= MAX_LONG ? v : null;
}

/** `value` when it is an https URL without userinfo on the API base's dashboard host, else null. */
function dashboardUrl(value: string | null, apiBase: string): string | null {
  if (value === null) {
    return null;
  }
  try {
    const target = new URL(value);
    const base = new URL(apiBase);
    const ok =
      target.protocol === "https:" &&
      target.username === "" &&
      target.password === "" &&
      target.host === dashboardHost(base.host);
    return ok ? value : null;
  } catch {
    return null;
  }
}

/** The first occurrence's allow-listed fields (G4). Anything unreadable becomes null. */
export function shapeOccurrence(raw: unknown): GitguardianOccurrenceFields {
  const r = asRecord(raw) ?? {};
  const source = asRecord(r["source"]) ?? {};
  return {
    source_type: text(source["type"]),
    source_full_name: text(source["full_name"]),
    source_url: text(source["url"], MAX_LONG),
    file_path: text(r["filepath"], MAX_LONG),
    commit_sha: text(r["sha"]),
    occurrence_url: text(r["url"], MAX_LONG),
    occurrence_date: text(r["date"]),
  };
}

function occurrenceAsRaw(o: GitguardianOccurrenceFields): Record<string, unknown> {
  return {
    filepath: o.file_path,
    sha: o.commit_sha,
    url: o.occurrence_url,
    date: o.occurrence_date,
    source: { type: o.source_type, full_name: o.source_full_name, url: o.source_url },
  };
}

function latestModified(row: Record<string, unknown>, fallback: number): number {
  const times = [row["date"], row["resolved_at"], row["ignored_at"]]
    .map(parseMs)
    .filter((t): t is number => t !== null);
  return times.length === 0 ? fallback : Math.max(...times);
}

export function mapGitguardianIncidentToItem(
  raw: unknown,
  ctx: GitguardianMappingContext,
): GitguardianIncidentRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }
  const id = row["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    return null;
  }

  const detector = asRecord(row["detector"]) ?? {};
  const displayName = text(detector["display_name"]);
  const title =
    nonEmptyText(row["incident_name"], MAX_NAME) ??
    nonEmptyText(detector["display_name"], MAX_NAME) ??
    `GitGuardian incident ${id}`;
  const severity = typeof row["severity"] === "string" ? row["severity"].toLowerCase() : null;
  const url = dashboardUrl(untruncatedUrl(row["gitguardian_url"]), ctx.apiBase);
  // Re-narrowed: a carried-forward value comes from the stored item, not from this response.
  const occurrence = shapeOccurrence(
    ctx.occurrence === null ? null : occurrenceAsRaw(ctx.occurrence),
  );

  const metadata: Record<string, unknown> = {
    incident_id: id,
    severity: severity === null ? null : severity.slice(0, MAX_DEFAULT),
    status: text(row["status"]),
    validity: text(row["validity"]),
    secret_revoked: boolOrNull(row["secret_revoked"]),
    occurrences_count: intOrNull(row["occurrences_count"]),
    regression: boolOrNull(row["regression"]),
    detector: text(detector["name"]),
    detector_display_name: displayName,
    detector_family: text(detector["family"]),
    date: text(row["date"]),
    resolved_at: text(row["resolved_at"]),
    ignored_at: text(row["ignored_at"]),
    ignore_reason: text(row["ignore_reason"]),
    source_type: occurrence.source_type,
    source_full_name: occurrence.source_full_name,
    source_url: occurrence.source_url,
    file_path: occurrence.file_path,
    commit_sha: occurrence.commit_sha,
    occurrence_url: occurrence.occurrence_url,
    occurrence_date: occurrence.occurrence_date,
    occurrence_synced_count: intOrNull(ctx.occurrenceSyncedCount),
  };

  return {
    service: "gitguardian",
    type: "secret_incident",
    externalId: String(id),
    title,
    bodyPreview: title,
    url,
    canonicalUrl: url,
    modifiedAt: latestModified(row, ctx.syncedAt),
    metadata,
    syncedAt: ctx.syncedAt,
  };
}
