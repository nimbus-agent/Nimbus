// Phase 8 S5b: the `Cost context` field of a Terraform apply or destroy approval (owner ruling P8-4,
// revised: context, never a dollar delta). For each cloud service the plan changes resources in, the
// owner's own average daily spend on that service, per day with cost data in the last 30 whole UTC
// days, from the cost lines the cost views use (same source selection, so nothing is counted twice).
// It prices nothing: the cost lines hold spend per service and day, not per resource, so no figure
// here is this plan's cost, and the text says so. A mapped service with no lines reads `no history`
// (never 0), and a type with no mapping is listed as unmapped. Read-only; never part of the hashed
// plan text (I54).

import type { Database } from "bun:sqlite";

import type { PlanResource } from "../connectors/connector-writes/iac-plan-preview.ts";
import type { CostLine } from "./cost-line.ts";
import { type CostViewConfig, gatherCostViewInput } from "./cost-view-input.ts";
import { type CostServiceKey, costServiceForType } from "./iac-cost-services.ts";

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const SUFFIX = " — history only, not this plan's cost";
const UNMAPPED_SHOWN = 10;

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

/** The days that hold any cost line of `provider` in the window: the denominator of an average. */
function daysWithData(lines: readonly CostLine[], provider: string): number {
  const days = new Set<string>();
  for (const l of lines) if (l.provider === provider) days.add(l.chargeDay);
  return days.size;
}

/**
 * Average daily spend per currency for one service over the provider's days with data, or `[]`
 * when the service has no lines. Dividing by those days, not by 30, keeps a short history from
 * reading as a fraction of its real rate.
 */
function averages(
  lines: readonly CostLine[],
  key: CostServiceKey,
  days: number,
): { currency: string; perDay: number }[] {
  const names = new Set(key.serviceNames.map((n) => n.toLowerCase()));
  const sums = new Map<string, number>();
  for (const l of lines) {
    if (l.provider !== key.provider || !names.has(l.serviceName.toLowerCase())) continue;
    sums.set(l.currency, (sums.get(l.currency) ?? 0) + (l.effectiveCost ?? l.billedCost));
  }
  return [...sums]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([currency, total]) => ({ currency, perDay: total / Math.max(1, days) }));
}

/** A total at or under half a cent (credits included) is never printed as a price. */
function amountText(a: { currency: string; perDay: number }): string {
  return a.perDay <= 0.005
    ? `under 0.01 ${a.currency}/day net of credits`
    : `${a.perDay.toFixed(2)} ${a.currency}/day`;
}

function historyText(lines: readonly CostLine[], key: CostServiceKey): string {
  const days = daysWithData(lines, key.provider);
  const avg = averages(lines, key, days);
  if (avg.length === 0) return "no history";
  if (avg.every((a) => a.perDay <= 0.005)) return avg.map(amountText).join(", ");
  return `your spend averages ${avg.map(amountText).join(", ")} over ${String(days)} day${days === 1 ? "" : "s"} with cost data`;
}

function unmappedText(unmapped: readonly string[]): string {
  const shown = unmapped.slice(0, UNMAPPED_SHOWN).join(", ");
  const more =
    unmapped.length > UNMAPPED_SHOWN ? ` +${String(unmapped.length - UNMAPPED_SHOWN)} more` : "";
  return `unmapped: ${shown}${more} (no history)`;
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

/**
 * `view` is the `[cost]` config the cost views use: the same source selection (`[cost] authoritative`,
 * a FOCUS import set aside on days a cloud billing sync covers) applies here, so this figure agrees
 * with `nimbus cost` and an overlapping import is never counted twice.
 */
export function iacCostContext(
  db: Database,
  resources: readonly PlanResource[],
  nowMs: number,
  view: CostViewConfig,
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
      : gatherCostViewInput(
          db,
          view,
          {
            fromDay: dayString(today - WINDOW_DAYS * DAY_MS),
            toDay: dayString(today - DAY_MS),
            label: "the last 30 days",
          },
          nowMs,
        ).lines;
  const parts = groups.map(
    (g) => `${g.key.label} (${changeText(g.counts)}): ${historyText(lines, g.key)}`,
  );
  if (unmapped.length > 0) parts.push(unmappedText(unmapped));
  return `${parts.join("; ")}${SUFFIX}`;
}
