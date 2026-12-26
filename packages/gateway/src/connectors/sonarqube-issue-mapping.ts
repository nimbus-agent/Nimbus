import { pickEnum, pickIntField, pickStringArray } from "./_lib/field-helpers.ts";
import type { MappedRow } from "./mapped-row.ts";
import { asRecord, stringField } from "./unknown-record.ts";

type Severity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO";
const SEVERITIES: ReadonlySet<string> = new Set(["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"]);

type IssueType = "BUG" | "VULNERABILITY" | "CODE_SMELL";
const ISSUE_TYPES: ReadonlySet<string> = new Set(["BUG", "VULNERABILITY", "CODE_SMELL"]);

type IssueStatus = "OPEN" | "CONFIRMED" | "REOPENED" | "RESOLVED" | "CLOSED";
const ISSUE_STATUSES: ReadonlySet<string> = new Set([
  "OPEN",
  "CONFIRMED",
  "REOPENED",
  "RESOLVED",
  "CLOSED",
]);

export interface SonarMappingContext {
  readonly baseUrl: string;
  readonly organization: string;
  readonly syncedAt: number;
  /** The `scm` project link per project key (`api/project_links/search`); a batch spans many projects. */
  readonly scmUrlByProjectKey?: ReadonlyMap<string, string>;
}

export type SonarMappedRow = MappedRow<"sonarqube", "code_issue", string>;

export function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.codePointAt(end - 1) === 47) end -= 1;
  return s.slice(0, end);
}

/** The issue's page. Its `id` is the PROJECT's key, on SonarCloud and on a self-hosted server alike. */
export function issueUrl(baseUrl: string, projectKey: string, issueKey: string): string {
  const base = stripTrailingSlashes(baseUrl);
  if (projectKey !== "") {
    return `${base}/project/issues?id=${encodeURIComponent(projectKey)}&issues=${encodeURIComponent(issueKey)}&open=${encodeURIComponent(issueKey)}`;
  }
  return `${base}/project/issues?issues=${encodeURIComponent(issueKey)}&open=${encodeURIComponent(issueKey)}`;
}

export function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function extractFilePath(component: string): string | null {
  const idx = component.indexOf(":");
  if (idx < 0 || idx === component.length - 1) {
    return null;
  }
  return component.slice(idx + 1);
}

/** The issue's project, else the one its component names (`<project>:<path>`). */
function projectKeyOf(project: string | undefined, component: string): string {
  if (project !== undefined && project !== "") return project;
  const colon = component.indexOf(":");
  return colon < 0 ? component : component.slice(0, colon);
}

export function mapSonarIssueToItem(raw: unknown, ctx: SonarMappingContext): SonarMappedRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }
  const key = stringField(row, "key");
  if (key === undefined || key === "") {
    return null;
  }

  const message = stringField(row, "message") ?? key;
  const rule = stringField(row, "rule") ?? null;
  const component = stringField(row, "component") ?? "";
  const projectKey = projectKeyOf(stringField(row, "project"), component);
  const severity = pickEnum<Severity>(row["severity"], SEVERITIES);
  const issueType = pickEnum<IssueType>(row["type"], ISSUE_TYPES);
  const status = pickEnum<IssueStatus>(row["status"], ISSUE_STATUSES);
  const tags = pickStringArray(row["tags"]);
  const effort = stringField(row, "effort") ?? null;
  const debt = stringField(row, "debt") ?? null;
  const author = stringField(row, "author") ?? null;
  const line = pickIntField(row, "line");
  const filePath = extractFilePath(component);

  const creationDate = stringField(row, "creationDate") ?? null;
  const updateDate = stringField(row, "updateDate") ?? null;
  const modifiedAt = parseIsoMs(updateDate) ?? parseIsoMs(creationDate) ?? ctx.syncedAt;

  const canonicalUrl = issueUrl(ctx.baseUrl, projectKey, key);

  const metadata: Record<string, unknown> = {
    severity,
    type: issueType,
    status,
    rule,
    component,
    project_key: projectKey,
    file_path: filePath,
    line,
    tags,
    effort,
    debt,
    author,
    message,
    creation_date: creationDate,
    update_date: updateDate,
    canonical_url: canonicalUrl,
    organization: ctx.organization === "" ? null : ctx.organization,
    resolution: stringField(row, "resolution") ?? null,
    scm_url: ctx.scmUrlByProjectKey?.get(projectKey) ?? null,
  };

  return {
    service: "sonarqube",
    type: "code_issue",
    externalId: key,
    title: message,
    bodyPreview: message,
    url: canonicalUrl,
    canonicalUrl,
    modifiedAt,
    metadata,
    syncedAt: ctx.syncedAt,
  };
}
