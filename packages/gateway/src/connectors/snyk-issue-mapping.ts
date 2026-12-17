import { normalizeAdvisoryId } from "../security/findings/normalize.ts";
import { pickEnum, pickStringArray } from "./_lib/field-helpers.ts";
import { asRecord, stringField } from "./unknown-record.ts";

type Severity = "critical" | "high" | "medium" | "low";
const SEVERITIES: ReadonlySet<string> = new Set(["critical", "high", "medium", "low"]);

export interface SnykMappingContext {
  readonly orgId: string;
  readonly projectId: string;
  readonly syncedAt: number;
  /** From `/v1/org/<id>/projects`; absent when the project list did not carry them. */
  readonly projectName?: string | null;
  readonly projectOrigin?: string | null;
  readonly remoteRepoUrl?: string | null;
  /** The project's `type` (npm, maven, pip, ...). */
  readonly ecosystem?: string | null;
}

export interface SnykMappedRow {
  readonly service: "snyk";
  readonly type: "vulnerability";
  readonly externalId: string;
  readonly title: string;
  readonly body: string;
  readonly url: string | null;
  readonly canonicalUrl: string;
  readonly modifiedAt: number;
  readonly metadata: Record<string, unknown>;
  readonly syncedAt: number;
}

export function projectUrl(orgId: string, projectId: string): string {
  return `https://app.snyk.io/org/${orgId}/project/${projectId}`;
}

function firstString(arr: unknown): string | null {
  if (!Array.isArray(arr)) {
    return null;
  }
  for (const v of arr) {
    if (typeof v === "string" && v !== "") {
      return v;
    }
  }
  return null;
}

/** Every identifier value except CWE (a weakness class, not an advisory), normalized and de-duplicated. */
function advisoryIds(identifiers: Record<string, unknown>, fallbackId: string): string[] {
  const out: string[] = [];
  for (const [kind, values] of Object.entries(identifiers)) {
    if (kind.toUpperCase() === "CWE" || !Array.isArray(values)) {
      continue;
    }
    for (const v of values) {
      if (typeof v !== "string" || v.trim() === "") {
        continue;
      }
      const id = normalizeAdvisoryId(v);
      if (!out.includes(id)) {
        out.push(id);
      }
    }
  }
  return out.length > 0 ? out : [normalizeAdvisoryId(fallbackId)];
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function mapSnykAggregatedIssueToItem(
  raw: unknown,
  ctx: SnykMappingContext,
): SnykMappedRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }
  const id = stringField(row, "id");
  if (id === undefined || id === "") {
    return null;
  }

  const issueData = asRecord(row["issueData"]) ?? {};
  const fixInfo = asRecord(row["fixInfo"]) ?? {};
  const identifiers = asRecord(issueData["identifiers"]) ?? {};

  const title = stringField(issueData, "title") ?? id;
  const description = stringField(issueData, "description") ?? title;
  const url = stringField(issueData, "url") ?? null;
  const canonicalUrl = projectUrl(ctx.orgId, ctx.projectId);

  const disclosedAt = stringField(issueData, "disclosureTime") ?? null;
  const publishedAt = stringField(issueData, "publicationTime") ?? null;
  const modifiedAt = parseIsoMs(disclosedAt) ?? parseIsoMs(publishedAt) ?? ctx.syncedAt;

  const severity = pickEnum<Severity>(issueData["severity"], SEVERITIES);
  const cveId = firstString(identifiers["CVE"]);
  const pkgName = stringField(row, "pkgName") ?? null;
  const pkgVersions = pickStringArray(row["pkgVersions"]);
  const fixable = fixInfo["isFixable"];
  const fixVersion = firstString(fixInfo["fixedIn"]);
  const issueType = stringField(row, "issueType") ?? null;

  const metadata: Record<string, unknown> = {
    severity,
    cve_id: cveId,
    affected_package: pkgName,
    affected_versions: pkgVersions,
    fix_available: typeof fixable === "boolean" ? fixable : fixVersion !== null,
    fix_version: fixVersion,
    project_id: ctx.projectId,
    org_id: ctx.orgId,
    project_url: canonicalUrl,
    type: issueType,
    disclosed_at: disclosedAt,
    published_at: publishedAt,
    advisory_ids: advisoryIds(identifiers, id),
    ecosystem: ctx.ecosystem ?? null,
    ignored: row["isIgnored"] === true,
    exploit_maturity: stringField(issueData, "exploitMaturity") ?? null,
    project_name: ctx.projectName ?? null,
    project_origin: ctx.projectOrigin ?? null,
    remote_repo_url: ctx.remoteRepoUrl ?? null,
  };

  return {
    service: "snyk",
    type: "vulnerability",
    externalId: `${ctx.orgId}/${ctx.projectId}/${id}`,
    title,
    body: description,
    url,
    canonicalUrl,
    modifiedAt,
    metadata,
    syncedAt: ctx.syncedAt,
  };
}
