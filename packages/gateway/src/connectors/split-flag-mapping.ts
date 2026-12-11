import type { FlagChange } from "./flag-change.ts";
import type { MappedRow } from "./mapped-row.ts";
import type { SplitEnvState } from "./split-env-state.ts";
import { asRecord, numberField, stringField } from "./unknown-record.ts";

export interface SplitMappingContext {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly syncedAt: number;
  /** Per split name: the latest per-environment `lastUpdateTime` and the environments it has. */
  readonly changes?: ReadonlyMap<string, FlagChange>;
  /** Phase 8 S2d: per split name, its state in each read environment and whether that set is complete. */
  readonly rollout?: ReadonlyMap<string, SplitRollout>;
}

export type SplitRollout = {
  /** Keyed `"<environment name> (<id>)"` (`envKey`). */
  readonly states: Readonly<Record<string, SplitEnvState>>;
  /** True only when every environment of the workspace was read in full and gave this split a state. */
  readonly complete: boolean;
};

/** No canonical URL: Split's web app routes by organisation and environment ids the list lacks. */
export type SplitMappedRow = MappedRow<"split", "feature_flag", null>;

/** Tags shown per split. */
const MAX_TAGS = 50;

function tagNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const t of value) {
    const row = asRecord(t);
    const name = row === undefined ? undefined : stringField(row, "name");
    if (name !== undefined && name !== "") out.push(name);
  }
  return out.toSorted((a, b) => a.localeCompare(b)).slice(0, MAX_TAGS);
}

function nameOf(v: unknown): string | null {
  const row = asRecord(v);
  return row === undefined ? null : (stringField(row, "name") ?? null);
}

/**
 * One split (feature flag) DEFINITION from `GET /splits/ws/{workspaceId}`: name, description,
 * traffic type, tags, rollout status and creation time, plus the latest `lastUpdateTime` across its
 * environments as `updated_at` (from `ctx.changes`) and, since Phase 8 S2d, its reduced state per
 * environment as `env_rollout` / `env_rollout_complete` (from `ctx.rollout`; `split-env-state.ts`).
 * Treatments, rules and configurations themselves are not indexed (`split_definition_get` reads them).
 */
export function mapSplitToItem(raw: unknown, ctx: SplitMappingContext): SplitMappedRow | null {
  const row = asRecord(raw);
  if (row === undefined) return null;
  const name = stringField(row, "name");
  if (name === undefined || name === "") return null;

  const description = stringField(row, "description") ?? null;
  const created = numberField(row, "creationTime");
  const createdAtMs = created !== undefined && Number.isFinite(created) ? created : null;

  const metadata: Record<string, unknown> = {
    name,
    split_id: stringField(row, "id") ?? null,
    description,
    traffic_type: nameOf(row["trafficType"]),
    tags: tagNames(row["tags"]),
    rollout_status: nameOf(row["rolloutStatus"]),
    workspace_id: ctx.workspaceId,
    workspace_name: ctx.workspaceName,
    created_at: createdAtMs,
    updated_at: ctx.changes?.get(name)?.updatedAtMs ?? null,
    environments: ctx.changes?.get(name)?.environments ?? [],
    env_rollout: ctx.rollout?.get(name)?.states ?? {},
    env_rollout_complete: ctx.rollout?.get(name)?.complete ?? false,
  };

  return {
    service: "split",
    type: "feature_flag",
    externalId: `${ctx.workspaceId}:${name}`,
    title: name,
    bodyPreview: description ?? name,
    url: null,
    canonicalUrl: null,
    modifiedAt: createdAtMs ?? ctx.syncedAt,
    metadata,
    syncedAt: ctx.syncedAt,
  };
}
