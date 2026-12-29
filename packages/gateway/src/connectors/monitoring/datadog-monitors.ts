// The monitors of Datadog's `GET /api/v1/monitor?group_states=alert`, and which of their groups alert now.
// Written from Datadog's API reference. Pure.

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { isRecord } from "../../util/json-object.ts";
import { type AlertKey, alertKeyHash, cleanLabel, type MuteState } from "./alert-episodes.ts";
import { isSevereAlert } from "./alert-item.ts";
import type { FiringAlert } from "./firing-alerts.ts";

/** Tag name to its value; null when it has several. */
type Tags = ReadonlyMap<string, string | null>;

type AlertingGroup = {
  /** The group's tags as Datadog writes them, or `*`. */
  readonly name: string;
  readonly tags: Tags;
  /** Its latest trigger, or null when Datadog does not say. */
  readonly sinceMs: number | null;
};

export type DatadogMonitor = {
  readonly id: string;
  readonly name: string;
  readonly grouped: boolean;
  readonly tags: Tags;
  /** `P1` to `P5`, or empty. */
  readonly priority: string;
  readonly alerting: readonly AlertingGroup[];
};

function tagsOf(raw: readonly unknown[]): Tags {
  const tags = new Map<string, string | null>();
  for (const tag of raw) {
    const colon = typeof tag === "string" ? tag.indexOf(":") : -1;
    if (typeof tag !== "string" || colon < 1) continue;
    const name = tag.slice(0, colon).trim();
    const value = cleanLabel(tag.slice(colon + 1));
    if (value === "") continue;
    tags.set(name, tags.has(name) && tags.get(name) !== value ? null : value);
  }
  return tags;
}

/** The first of `names` that the group has, else the first that the monitor has. */
function tagValue(group: AlertingGroup, monitor: DatadogMonitor, names: readonly string[]): string {
  for (const tags of [group.tags, monitor.tags]) {
    for (const name of names) {
      const value = tags.get(name);
      if (typeof value === "string") return value;
    }
  }
  return "";
}

function severityOf(monitor: DatadogMonitor, group: AlertingGroup): string {
  return tagValue(group, monitor, ["severity"]) || monitor.priority;
}
const isSilent = (severity: string): boolean => severity.toLowerCase() === "none";

function groupOf(name: string, state: unknown): AlertingGroup {
  const ts = isRecord(state) ? state["last_triggered_ts"] : undefined;
  return {
    name,
    tags: tagsOf(name.split(",")),
    sinceMs: typeof ts === "number" && ts > 0 ? ts * 1000 : null,
  };
}

function alertingGroups(raw: Readonly<Record<string, unknown>>): AlertingGroup[] {
  // A draft tells nobody.
  if (raw["draft_status"] === "draft") return [];
  const state = raw["state"];
  const groups = isRecord(state) && isRecord(state["groups"]) ? state["groups"] : {};
  const alerting = Object.entries(groups)
    .filter(([, g]) => isRecord(g) && g["status"] === "Alert")
    .map(([name, g]) => groupOf(name, g));
  return alerting.length === 0 && raw["overall_state"] === "Alert"
    ? [groupOf("*", undefined)]
    : alerting;
}

function monitorOf(raw: unknown): DatadogMonitor | null {
  if (!isRecord(raw)) return null;
  const { id: rawId, name, priority, tags, multi } = raw;
  const id = typeof rawId === "number" ? String(rawId) : rawId;
  if (typeof id !== "string" || id === "") return null;
  return {
    id,
    name: typeof name === "string" && name !== "" ? name : `monitor ${id}`,
    grouped: multi === true,
    tags: tagsOf(Array.isArray(tags) ? (tags as unknown[]) : []),
    priority:
      typeof priority === "number" && [1, 2, 3, 4, 5].includes(priority)
        ? `P${String(priority)}`
        : "",
    alerting: alertingGroups(raw),
  };
}

/** Null when the answer is no list. An entry without an id is skipped, but counted. */
export function parseMonitorPage(
  text: string,
): { readonly monitors: DatadogMonitor[]; readonly rawCount: number } | null {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const monitors = (list as unknown[]).map(monitorOf).filter((m) => m !== null);
  return { monitors, rawCount: list.length };
}

/** Those with something to tell: the severe first, then the latest. */
export function alertingMonitorIds(monitors: readonly DatadogMonitor[]): string[] {
  const ranked = monitors.flatMap((m) => {
    const severities = m.alerting.map((g) => severityOf(m, g)).filter((s) => !isSilent(s));
    if (severities.length === 0) return [];
    const latestMs = m.alerting.reduce((max, g) => Math.max(max, g.sinceMs ?? 0), 0);
    return [{ id: m.id, severe: severities.some(isSevereAlert), latestMs }];
  });
  ranked.sort(
    (a, b) =>
      Number(b.severe) - Number(a.severe) || b.latestMs - a.latestMs || codeUnitCompare(a.id, b.id),
  );
  return ranked.map((r) => r.id);
}

type Instance = { readonly sinceMs: number | null; readonly muted: MuteState };

function mutedOf(instances: readonly Instance[]): MuteState {
  if (instances.some((i) => i.muted === "no")) return "no";
  return instances.every((i) => i.muted === "yes") ? "yes" : "unknown";
}

function alertOf(
  keyHash: string,
  key: AlertKey,
  instances: readonly Instance[],
  nowMs: number,
): FiringAlert {
  const count = instances.length;
  const known = instances.map((i) => i.sinceMs).filter((ms) => ms !== null);
  const sinceMs = known.reduce((min, ms) => Math.min(min, ms), nowMs);
  const now = [nowMs, count] as const;
  return {
    keyHash,
    sinceMs,
    sinceKnown: known.length > 0,
    series: {
      key,
      points: sinceMs < nowMs ? [[sinceMs, count], now] : [now],
      ...(known.length > 0 ? { unbroken: true as const } : {}),
    },
    summary: undefined,
    muted: mutedOf(instances),
  };
}

/** One entry per alert, however many groups of however many monitors it has. */
export function firingMonitors(
  monitors: readonly DatadogMonitor[],
  serviceLabel: string,
  nowMs: number,
  muteOf: (monitorId: string, group: string, grouped: boolean) => MuteState,
): FiringAlert[] {
  const byKey = new Map<string, { key: AlertKey; instances: Instance[] }>();
  for (const m of monitors) {
    for (const g of m.alerting) {
      const key = {
        name: cleanLabel(m.name),
        service: tagValue(g, m, [serviceLabel]),
        environment: tagValue(g, m, ["environment", "env"]),
        severity: severityOf(m, g),
      };
      if (isSilent(key.severity)) continue;
      const hash = alertKeyHash(key);
      const entry = byKey.get(hash) ?? { key, instances: [] };
      byKey.set(hash, entry);
      entry.instances.push({ sinceMs: g.sinceMs, muted: muteOf(m.id, g.name, m.grouped) });
    }
  }
  return [...byKey].map(([hash, { key, instances }]) => alertOf(hash, key, instances, nowMs));
}
