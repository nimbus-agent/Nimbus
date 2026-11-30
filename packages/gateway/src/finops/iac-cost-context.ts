// Phase 8 S5b: the `Cost context` field of a Terraform apply or destroy approval (owner ruling P8-4,
// revised: context, never a dollar delta). For each cloud service the plan changes resources in, the
// owner's own average daily spend on that service over the last 30 whole UTC days, from `cost_line`.
// It prices nothing: the cost lines hold spend per service and day, not per resource, so no figure
// here is this plan's cost, and the text says so. A mapped service with no lines reads `no history`
// (never 0), and a type with no mapping is listed as unmapped. Read-only; never part of the hashed
// plan text (I54).

import type { Database } from "bun:sqlite";

import type { PlanResource } from "../connectors/connector-writes/iac-plan-preview.ts";
import { readCostLines } from "./cost-line-store.ts";
import { type CostServiceKey, costServiceForType } from "./iac-cost-services.ts";

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const SUFFIX = " — history only, not this plan's cost";

const ACTION_WORDS: readonly (readonly [PlanResource["action"], string])[] = [
  ["create", "created"],
  ["update", "updated"],
  ["replace", "replaced"],
  ["delete", "destroyed"],
];

type Group = { readonly key: CostServiceKey; readonly counts: Map<PlanResource["action"], number> };

function dayString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function changeText(counts: ReadonlyMap<PlanResource["action"], number>): string {
  return ACTION_WORDS.filter(([a]) => (counts.get(a) ?? 0) > 0)
    .map(([a, word]) => `${String(counts.get(a))} ${word}`)
    .join(", ");
}

/** Average daily spend per currency for one service, or `[]` when it has no lines in the window. */
function averages(
  lines: ReturnType<typeof readCostLines>,
  key: CostServiceKey,
): { currency: string; perDay: number }[] {
  const names = new Set(key.serviceNames.map((n) => n.toLowerCase()));
  const sums = new Map<string, number>();
  for (const l of lines) {
    if (l.provider !== key.provider || !names.has(l.serviceName.toLowerCase())) continue;
    sums.set(l.currency, (sums.get(l.currency) ?? 0) + (l.effectiveCost ?? l.billedCost));
  }
  return [...sums]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([currency, total]) => ({ currency, perDay: total / WINDOW_DAYS }));
}

function groupResources(resources: readonly PlanResource[]): {
  groups: Group[];
  unmapped: string[];
} {
  const byLabel = new Map<string, Group>();
  const unmapped: string[] = [];
  for (const r of resources) {
    const key = costServiceForType(r.type);
    if (key === undefined) {
      if (!unmapped.includes(r.type)) unmapped.push(r.type);
      continue;
    }
    const id = `${key.provider}:${key.label}`;
    let g = byLabel.get(id);
    if (g === undefined) {
      g = { key, counts: new Map() };
      byLabel.set(id, g);
    }
    g.counts.set(r.action, (g.counts.get(r.action) ?? 0) + 1);
  }
  return { groups: [...byLabel.values()], unmapped };
}

export function iacCostContext(
  db: Database,
  resources: readonly PlanResource[],
  nowMs: number,
): string | undefined {
  if (resources.length === 0) return undefined;
  const { groups, unmapped } = groupResources(resources);
  const today = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate(),
  );
  const lines =
    groups.length === 0
      ? []
      : readCostLines(db, {
          fromDay: dayString(today - WINDOW_DAYS * DAY_MS),
          toDay: dayString(today - DAY_MS),
        });
  const parts = groups.map((g) => {
    const avg = averages(lines, g.key);
    const history =
      avg.length === 0
        ? "no history"
        : `your spend averages ${avg.map((a) => `${a.perDay.toFixed(2)} ${a.currency}/day`).join(", ")} over the last ${String(WINDOW_DAYS)} days`;
    return `${g.key.label} (${changeText(g.counts)}): ${history}`;
  });
  if (unmapped.length > 0) parts.push(`unmapped: ${unmapped.join(", ")} (no history)`);
  return `${parts.join("; ")}${SUFFIX}`;
}
