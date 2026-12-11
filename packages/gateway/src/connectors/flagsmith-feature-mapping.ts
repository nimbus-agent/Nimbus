import type { FlagChange } from "./flag-change.ts";
import type { MappedRow } from "./mapped-row.ts";
import { asRecord, stringField } from "./unknown-record.ts";

export interface FlagsmithMappingContext {
  readonly apiBase: string;
  readonly projectId: number;
  readonly projectName: string;
  readonly tagMap: Record<number, string>;
  readonly syncedAt: number;
  /** Per feature id: the latest environment feature-state `updated_at` and its environments. */
  readonly changes?: ReadonlyMap<number, FlagChange>;
  /** Per feature id: on/off per environment name, present only when every environment was read (S2b). */
  readonly envStates?: ReadonlyMap<number, Readonly<Record<string, boolean>>>;
}

export type FlagsmithMappedRow = MappedRow<"flagsmith", "feature_flag", string>;

export function appBaseFromApiBase(apiBase: string): string {
  try {
    const u = new URL(apiBase);
    const host = u.hostname.startsWith("api.") ? `app.${u.hostname.slice(4)}` : u.hostname;
    const portSuffix = u.port === "" ? "" : `:${u.port}`;
    return `${u.protocol}//${host}${portSuffix}`;
  } catch {
    return "https://app.flagsmith.com";
  }
}

export function featureUrl(apiBase: string, projectId: number): string {
  return `${appBaseFromApiBase(apiBase)}/project/${encodeURIComponent(String(projectId))}`;
}

function parseIsoMs(v: unknown): number | null {
  return typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;
}

function resolveTags(value: unknown, tagMap: Record<number, string>): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const labels: string[] = [];
  for (const id of value) {
    if (typeof id !== "number") {
      continue;
    }
    const label = tagMap[id];
    if (label !== undefined && label !== "") {
      labels.push(label);
    }
  }
  return labels.sort((a, b) => a.localeCompare(b));
}

export function mapFlagsmithFeatureToItem(
  raw: unknown,
  ctx: FlagsmithMappingContext,
): FlagsmithMappedRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }
  const name = stringField(row, "name");
  if (name === undefined || name === "") {
    return null;
  }

  const type = stringField(row, "type") ?? null;
  const initialValue = stringField(row, "initial_value") ?? null;
  const description = stringField(row, "description") ?? null;
  const tags = resolveTags(row["tags"], ctx.tagMap);
  const ownerCount = Array.isArray(row["owners"]) ? row["owners"].length : 0;
  const createdAtMs = parseIsoMs(row["created_date"]);
  const featureId = row["id"];
  const change = typeof featureId === "number" ? ctx.changes?.get(featureId) : undefined;
  const envStates = typeof featureId === "number" ? ctx.envStates?.get(featureId) : undefined;

  const modifiedAt = createdAtMs ?? ctx.syncedAt;
  const canonicalUrl = featureUrl(ctx.apiBase, ctx.projectId);
  const title = name;
  const bodyPreview = description ?? title;

  const metadata: Record<string, unknown> = {
    name,
    type,
    default_enabled: row["default_enabled"] === true,
    initial_value: initialValue,
    description,
    tags,
    is_archived: row["is_archived"] === true,
    owner_count: ownerCount,
    project_id: ctx.projectId,
    project_name: ctx.projectName,
    created_at: createdAtMs,
    updated_at: change?.updatedAtMs ?? null,
    environments: change?.environments ?? [],
    // Undefined (omitted by JSON) unless every environment's state was read.
    env_states: envStates,
    canonical_url: canonicalUrl,
  };

  return {
    service: "flagsmith",
    type: "feature_flag",
    externalId: `${ctx.projectId}:${name}`,
    title,
    bodyPreview,
    url: canonicalUrl,
    canonicalUrl,
    modifiedAt,
    metadata,
    syncedAt: ctx.syncedAt,
  };
}
