import { pickEnum } from "./_lib/field-helpers.ts";
import type { MappedRow } from "./mapped-row.ts";
import { asRecord, stringField } from "./unknown-record.ts";

type Severity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFORMATIONAL";
const SEVERITIES: ReadonlySet<string> = new Set([
  "CRITICAL",
  "HIGH",
  "MEDIUM",
  "LOW",
  "INFORMATIONAL",
]);

type Status = "OPEN" | "IN_PROGRESS" | "RESOLVED" | "REJECTED";
const STATUSES: ReadonlySet<string> = new Set(["OPEN", "IN_PROGRESS", "RESOLVED", "REJECTED"]);

export interface WizMappingContext {
  readonly apiBaseUrl: string;
  readonly syncedAt: number;
}

export type WizMappedRow = MappedRow<"wiz", "issue", string>;

export function issueUrl(apiBaseUrl: string, issueId: string): string {
  try {
    const u = new URL(apiBaseUrl);
    const host = u.hostname.startsWith("api.") ? u.hostname.slice(4) : u.hostname;
    return `${u.protocol}//${host}/issues#~(issue~'${encodeURIComponent(issueId)})`;
  } catch {
    return `${apiBaseUrl}#issue=${encodeURIComponent(issueId)}`;
  }
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

interface ProjectRef {
  readonly id: string;
  readonly name: string;
  readonly impact: string | null;
}

/** Highest first. */
const BUSINESS_IMPACTS = ["HBI", "MBI", "LBI"] as const;

/** Tags are the customer's own text: the value of the first of these keys is the only one ever stored. */
const SERVICE_TAGS = ["service", "app", "application", "app.kubernetes.io/name"];
const SERVICE_TAG_MAX = 128;

function serviceTagOf(tags: unknown): string | null {
  const entries = Object.entries(asRecord(tags) ?? {});
  for (const key of SERVICE_TAGS) {
    const value = entries.find(([k]) => k.toLowerCase() === key)?.[1];
    if (typeof value === "string" && value !== "") return value.slice(0, SERVICE_TAG_MAX);
  }
  return null;
}

function extractProjects(value: unknown): ProjectRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: ProjectRef[] = [];
  for (const p of value) {
    const row = asRecord(p);
    if (row === undefined) {
      continue;
    }
    const id = stringField(row, "id");
    if (id === undefined || id === "") {
      continue;
    }
    const impact = stringField(asRecord(row["riskProfile"]) ?? {}, "businessImpact") ?? null;
    out.push({ id, name: stringField(row, "name") ?? id, impact });
  }
  return out;
}

export function mapWizIssueToItem(raw: unknown, ctx: WizMappingContext): WizMappedRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }
  const id = stringField(row, "id");
  if (id === undefined || id === "") {
    return null;
  }

  const sourceRule = asRecord(row["sourceRule"]) ?? {};
  const sourceRuleId = stringField(sourceRule, "id") ?? null;
  const sourceRuleName = stringField(sourceRule, "name") ?? null;

  const entity = asRecord(row["entitySnapshot"]) ?? {};
  const entityId = stringField(entity, "id") ?? null;
  const entityName = stringField(entity, "name") ?? null;
  const entityType = stringField(entity, "type") ?? null;

  // `repoUrl` is not in the sync query yet (the Wiz schema is not public, so no repo field is confirmed);
  // it is mapped only when a node carries it.
  const repoUrl = stringField(entity, "repoUrl") ?? null;

  const projects = extractProjects(row["projects"]);

  const severity = pickEnum<Severity>(row["severity"], SEVERITIES);
  const status = pickEnum<Status>(row["status"], STATUSES);
  const issueType = stringField(row, "type") ?? null;
  const description = stringField(sourceRule, "description") ?? null;
  const remediation =
    stringField(sourceRule, "resolutionRecommendation") ??
    stringField(sourceRule, "remediationInstructions") ??
    null;
  const createdAt = stringField(row, "createdAt") ?? null;
  const updatedAt = stringField(row, "updatedAt") ?? null;
  // No closing time is asked for (not every known client of this API does); the last change stands in for it.
  const resolvedAt = status === "RESOLVED" || status === "REJECTED" ? updatedAt : null;
  const modifiedAt = parseIsoMs(updatedAt) ?? parseIsoMs(createdAt) ?? ctx.syncedAt;

  const canonicalUrl = issueUrl(ctx.apiBaseUrl, id);
  const title = sourceRuleName ?? id;
  const bodyPreview = description ?? title;

  const metadata: Record<string, unknown> = {
    severity,
    status,
    type: issueType,
    source_rule_id: sourceRuleId,
    source_rule_name: sourceRuleName,
    entity_id: entityId,
    entity_name: entityName,
    entity_type: entityType,
    rule_type: stringField(sourceRule, "__typename") ?? null,
    native_type: stringField(entity, "nativeType") ?? null,
    provider_id: stringField(entity, "providerId") ?? null,
    cloud_platform: stringField(entity, "cloudPlatform") ?? null,
    region: stringField(entity, "region") ?? null,
    account_id: stringField(entity, "subscriptionExternalId") ?? null,
    account_name: stringField(entity, "subscriptionName") ?? null,
    business_impact: BUSINESS_IMPACTS.find((i) => projects.some((p) => p.impact === i)) ?? null,
    resource_service: serviceTagOf(entity["tags"]),
    ...(repoUrl === null ? {} : { repo_url: repoUrl }),
    project_ids: projects.map((p) => p.id),
    project_names: projects.map((p) => p.name),
    description,
    remediation,
    created_at: createdAt,
    updated_at: updatedAt,
    resolved_at: resolvedAt,
    canonical_url: canonicalUrl,
  };

  return {
    service: "wiz",
    type: "issue",
    externalId: id,
    title,
    bodyPreview,
    url: canonicalUrl,
    canonicalUrl,
    modifiedAt,
    metadata,
    syncedAt: ctx.syncedAt,
  };
}
