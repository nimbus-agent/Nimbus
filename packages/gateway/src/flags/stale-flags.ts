// Phase 8 S2a: which indexed feature flags are stale (owner rulings P8-3, P8-6).
//
// The rule runs only where the index holds the data it needs:
// - LaunchDarkly indexes per-environment on/off (`env_states`) and its own last change
//   (`updated_at`): stale `on-everywhere-unchanged` when every environment is on and the flag has
//   not changed for N days; stale `launchdarkly-temporary` when the flag is marked temporary and
//   has not changed for N days. With no change time it is `unverifiable`, never fresh.
// - Unleash contributes its own judgement, the `stale` marker.
// - Flagsmith (S2b) and Split (S2d) are judged only when every environment was read in full; until
//   then their flags are `cannot_judge` and counted, never reported as fresh, however old. Split has
//   treatments, not on/off: stale `split-single-treatment` when every environment serves one and the
//   same treatment to everyone (including `off`) and nothing changed for N days; stale
//   `split-killed-everywhere` when it is killed in every environment and as old.
// - An archived flag is excluded entirely.
// Pure apart from `selectFlagRows`, which only reads.

import type { Database } from "bun:sqlite";

import type { FeatureFlagBinding } from "../metrics/dora-config.ts";
import { bindingClauses } from "./flag-bindings.ts";

const DAY_MS = 86_400_000;

export type StaleRule =
  | "on-everywhere-unchanged"
  | "launchdarkly-temporary"
  | "unleash-stale"
  | "statsig-stale"
  | "split-single-treatment"
  | "split-killed-everywhere";

export type FlagRow = {
  readonly id: string;
  readonly service: string;
  readonly externalId: string;
  readonly title: string;
  readonly url: string | null;
  readonly metadata: Record<string, unknown>;
};

export type FlagVerdict =
  | { readonly kind: "stale"; readonly rules: readonly StaleRule[] }
  | { readonly kind: "fresh" }
  | { readonly kind: "unverifiable" }
  | { readonly kind: "cannot_judge"; readonly reason: "no_environment_state" }
  | { readonly kind: "archived" }
  /** A Statsig dynamic config: a value, not an on/off flag, so never judged and never counted. */
  | { readonly kind: "not_applicable" };

export type StaleFlag = FlagRow & { readonly rules: readonly StaleRule[] };

export type FlagsReport = {
  readonly stale: readonly StaleFlag[];
  readonly fresh: number;
  readonly unverifiable: number;
  readonly cannotJudge: Readonly<Record<string, number>>;
  readonly archived: number;
  readonly notApplicable: number;
};

/** A flag's own last change, or null when the connector recorded none. */
export function flagUpdatedAt(row: FlagRow): number | null {
  // lane-census: scope=feature_flag service=launchdarkly,flagsmith,split,unleash
  const v = row.metadata["updated_at"];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function isArchived(row: FlagRow): boolean {
  // lane-census: scope=feature_flag service=launchdarkly,unleash
  const archived = row.metadata["archived"] === true;
  // lane-census: scope=feature_flag service=flagsmith
  const isArchived = row.metadata["is_archived"] === true;
  return archived || isArchived;
}

function onEverywhere(envStates: unknown): boolean {
  if (envStates === null || typeof envStates !== "object" || Array.isArray(envStates)) return false;
  const values = Object.values(envStates as Record<string, unknown>);
  return values.length > 0 && values.every((v) => v === true);
}

function judgeLaunchDarkly(row: FlagRow, nowMs: number, staleAfterDays: number): FlagVerdict {
  const updatedAt = flagUpdatedAt(row);
  if (updatedAt === null) return { kind: "unverifiable" };
  if (updatedAt > nowMs - staleAfterDays * DAY_MS) return { kind: "fresh" };
  const rules: StaleRule[] = [];
  // lane-census: scope=feature_flag service=launchdarkly
  const envStates = row.metadata["env_states"];
  // lane-census: scope=feature_flag service=launchdarkly
  const temporary = row.metadata["temporary"] === true;
  if (onEverywhere(envStates)) rules.push("on-everywhere-unchanged");
  if (temporary) rules.push("launchdarkly-temporary");
  return rules.length === 0 ? { kind: "fresh" } : { kind: "stale", rules };
}

/** Flagsmith (S2b): judged only with a complete per-environment state; else it cannot be judged. */
function judgeFlagsmith(row: FlagRow, nowMs: number, staleAfterDays: number): FlagVerdict {
  // lane-census: scope=feature_flag service=flagsmith
  const envStates = row.metadata["env_states"];
  const values =
    envStates !== null && typeof envStates === "object" && !Array.isArray(envStates)
      ? Object.values(envStates as Record<string, unknown>)
      : [];
  if (values.length === 0 || !values.every((v) => typeof v === "boolean")) {
    return { kind: "cannot_judge", reason: "no_environment_state" };
  }
  const updatedAt = flagUpdatedAt(row);
  if (updatedAt === null) return { kind: "unverifiable" };
  if (updatedAt > nowMs - staleAfterDays * DAY_MS) return { kind: "fresh" };
  return onEverywhere(envStates)
    ? { kind: "stale", rules: ["on-everywhere-unchanged"] }
    : { kind: "fresh" };
}

/** Statsig (S2b): its own `STALE` verdict on a gate; no per-environment state to judge otherwise. */
function judgeStatsig(row: FlagRow): FlagVerdict {
  // lane-census: scope=feature_flag
  const kind = row.metadata["kind"];
  // lane-census: scope=feature_flag
  const lifecycle = row.metadata["statsig_type"];
  if (kind !== "gate") return { kind: "not_applicable" };
  return lifecycle === "STALE"
    ? { kind: "stale", rules: ["statsig-stale"] }
    : { kind: "cannot_judge", reason: "no_environment_state" };
}

type SplitState = { readonly killed: boolean; readonly single: string | null };

/** `env_rollout`'s values, or null when it is not a non-empty record of readable states. */
function splitStates(v: unknown): SplitState[] | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const out: SplitState[] = [];
  for (const s of Object.values(v as Record<string, unknown>)) {
    if (s === null || typeof s !== "object") return null;
    const { killed, single } = s as { killed?: unknown; single?: unknown };
    if (typeof killed !== "boolean") return null;
    if (single !== null && (typeof single !== "string" || single === "")) return null;
    out.push({ killed, single });
  }
  return out.length > 0 ? out : null;
}

/** Split (S2d): judged from its per-environment rollout state, only when that state is complete. */
function judgeSplit(row: FlagRow, nowMs: number, staleAfterDays: number): FlagVerdict {
  // lane-census: scope=feature_flag service=split
  const complete = row.metadata["env_rollout_complete"];
  // lane-census: scope=feature_flag service=split
  const rollout = row.metadata["env_rollout"];
  const states = complete === true ? splitStates(rollout) : null;
  if (states === null) return { kind: "cannot_judge", reason: "no_environment_state" };
  const updatedAt = flagUpdatedAt(row);
  if (updatedAt === null) return { kind: "unverifiable" };
  if (updatedAt > nowMs - staleAfterDays * DAY_MS) return { kind: "fresh" };
  const first = states[0]?.single ?? null;
  if (first !== null && states.every((st) => !st.killed && st.single === first)) {
    return { kind: "stale", rules: ["split-single-treatment"] };
  }
  if (states.every((st) => st.killed)) return { kind: "stale", rules: ["split-killed-everywhere"] };
  return { kind: "fresh" };
}

export function judgeFlag(row: FlagRow, nowMs: number, staleAfterDays: number): FlagVerdict {
  if (isArchived(row)) return { kind: "archived" };
  switch (row.service) {
    case "launchdarkly":
      return judgeLaunchDarkly(row, nowMs, staleAfterDays);
    case "flagsmith":
      return judgeFlagsmith(row, nowMs, staleAfterDays);
    case "statsig":
      return judgeStatsig(row);
    case "split":
      return judgeSplit(row, nowMs, staleAfterDays);
    case "unleash":
      // lane-census: scope=feature_flag service=unleash
      return row.metadata["stale"] === true
        ? { kind: "stale", rules: ["unleash-stale"] }
        : { kind: "fresh" };
    default:
      return { kind: "cannot_judge", reason: "no_environment_state" };
  }
}

/** Oldest change first; a stale flag with no change time after them; ties by title. */
function staleOrder(a: StaleFlag, b: StaleFlag): number {
  const ta = flagUpdatedAt(a);
  const tb = flagUpdatedAt(b);
  if (ta !== tb) {
    if (ta === null) return 1;
    if (tb === null) return -1;
    return ta - tb;
  }
  if (a.title === b.title) return 0;
  return a.title < b.title ? -1 : 1;
}

export function buildFlagsReport(
  rows: readonly FlagRow[],
  nowMs: number,
  staleAfterDays: number,
): FlagsReport {
  const stale: StaleFlag[] = [];
  const cannotJudge: Record<string, number> = {};
  let fresh = 0;
  let unverifiable = 0;
  let archived = 0;
  let notApplicable = 0;
  for (const row of rows) {
    const v = judgeFlag(row, nowMs, staleAfterDays);
    if (v.kind === "stale") stale.push({ ...row, rules: v.rules });
    else if (v.kind === "fresh") fresh++;
    else if (v.kind === "unverifiable") unverifiable++;
    else if (v.kind === "archived") archived++;
    else if (v.kind === "not_applicable") notApplicable++;
    else cannotJudge[row.service] = (cannotJudge[row.service] ?? 0) + 1;
  }
  stale.sort(staleOrder);
  return { stale, fresh, unverifiable, cannotJudge, archived, notApplicable };
}

function parseMetadata(raw: string | null): Record<string, unknown> {
  if (raw === null) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function selectFlagRows(
  db: Database,
  filter: { readonly bindings?: readonly FeatureFlagBinding[]; readonly environment?: string },
): FlagRow[] {
  if (filter.bindings !== undefined && filter.bindings.length === 0) return [];
  let sql =
    "SELECT i.id, i.service, i.external_id, i.title, i.url, i.metadata FROM item i WHERE i.type = 'feature_flag'";
  const params: (string | number)[] = [];
  if (filter.bindings !== undefined) {
    const bound = bindingClauses(filter.bindings);
    sql += ` AND (${bound.sql})`;
    params.push(...bound.params);
  }
  sql += " ORDER BY i.service, i.external_id";
  const rows = db.query(sql).all(...params) as {
    id: string;
    service: string;
    external_id: string;
    title: string;
    url: string | null;
    metadata: string | null;
  }[];
  const out: FlagRow[] = rows.map((r) => ({
    id: r.id,
    service: r.service,
    externalId: r.external_id,
    title: r.title,
    url: r.url,
    metadata: parseMetadata(r.metadata),
  }));
  if (filter.environment === undefined) return out;
  const env = filter.environment;
  return out.filter((r) => {
    // lane-census: scope=feature_flag service=launchdarkly,flagsmith,split,unleash
    const envs = r.metadata["environments"];
    return Array.isArray(envs) && envs.includes(env);
  });
}
