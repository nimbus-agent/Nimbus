/** Deployments in the window, their correlation with what broke, and what falls due next. */

import type { Database } from "bun:sqlite";
import { dueInstant } from "../../briefing/briefing-due.ts";
import { effectiveDueKind, SNAPSHOT_SERVICES } from "../../trackers/registry.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { finiteFieldOrNull } from "../../util/json-values.ts";
import { listWorkSnapshot } from "../work-snapshot-store.ts";
import { HANDOFF_DUE_HORIZON_MS } from "./limits.ts";
import { openAt, type Scope, type Tracked } from "./tracked-items.ts";
import type {
  HandoffDeployCorrelation,
  HandoffDeployment,
  HandoffDueItem,
  HandoffServiceBinding,
  HandoffWindow,
} from "./types.ts";

export function readDeployments(
  db: Database,
  win: HandoffWindow,
  scope: Scope,
): { all: HandoffDeployment[]; anyIndexed: boolean } {
  const anyIndexed =
    (db.query("SELECT 1 AS x FROM deployment_items LIMIT 1").get() as { x: number } | null) !==
    null;
  const rows = db
    .query(
      `SELECT d.id, d.provider, d.nimbus_service_id, d.environment, d.sha, d.started_at_ms,
              d.conclusion, i.title AS title, i.url AS url
         FROM deployment_items d
         LEFT JOIN item i ON i.id = d.id
        WHERE d.started_at_ms >= ? AND d.started_at_ms <= ?
        ORDER BY d.started_at_ms, d.id`,
    )
    .all(win.fromMs, win.toMs) as Array<{
    id: string;
    provider: string;
    nimbus_service_id: string;
    environment: string;
    sha: string;
    started_at_ms: number;
    conclusion: string;
    title: string | null;
    url: string | null;
  }>;
  const all = rows
    .filter((r) => scope.serviceIds === null || scope.serviceIds.has(r.nimbus_service_id))
    .map((r) => ({
      id: r.id,
      title: r.title ?? r.id,
      url: r.url,
      serviceId: r.nimbus_service_id,
      environment: r.environment,
      provider: r.provider,
      conclusion: r.conclusion,
      startedAtMs: r.started_at_ms,
      sha: r.sha,
    }));
  return { all, anyIndexed };
}

export function correlate(
  deployments: readonly HandoffDeployment[],
  tracked: readonly Tracked[],
  configs: readonly HandoffServiceBinding[],
  win: HandoffWindow,
  atNow: boolean,
): HandoffDeployCorrelation[] {
  const out: HandoffDeployCorrelation[] = [];
  for (const d of deployments) {
    const cfg = configs.find((c) => c.serviceId === d.serviceId);
    if (cfg === undefined) continue;
    const spanMs = cfg.incidentWindowMinutes * 60_000;
    const tags = new Set(cfg.jsmAlertTags.map((t) => t.trim().toLowerCase()));
    const items = tracked
      .filter((t) => {
        if (t.openedAtMs === null) return false;
        if (t.openedAtMs < d.startedAtMs || t.openedAtMs > d.startedAtMs + spanMs) return false;
        if (t.source === "pagerduty") {
          return (
            t.pagerdutyServiceId !== null && cfg.pagerdutyServices.includes(t.pagerdutyServiceId)
          );
        }
        return t.tags.some((tag) => tags.has(tag.trim().toLowerCase()));
      })
      .map((t) => ({
        source: t.source,
        itemId: t.itemId,
        title: t.title,
        openedAtMs: t.openedAtMs as number,
        stillOpen: openAt(t, win.toMs, atNow) === "open",
      }));
    if (items.length > 0) out.push({ deployment: d, items });
  }
  return out;
}

export function readDue(
  db: Database,
  win: HandoffWindow,
  zone: string,
): { due: HandoffDueItem[]; snapshotRows: number } {
  const out: HandoffDueItem[] = [];
  let snapshotRows = 0;
  for (const service of SNAPSHOT_SERVICES) {
    const members = listWorkSnapshot(db, service, "assigned");
    snapshotRows += members.length;
    for (const m of members) {
      const row = db.query("SELECT title, url, metadata FROM item WHERE id = ?").get(m.itemId) as {
        title: string;
        url: string | null;
        metadata: string | null;
      } | null;
      if (row === null) continue;
      const meta = parseJsonObject(row.metadata);
      const dueAt = meta === null ? null : finiteFieldOrNull(meta, "due_at_ms");
      if (meta === null || dueAt === null) continue;
      const dueMs = dueInstant(effectiveDueKind(service, meta), dueAt, zone);
      if (dueMs > win.toMs + HANDOFF_DUE_HORIZON_MS) continue;
      out.push({
        service,
        itemId: m.itemId,
        title: row.title,
        url: row.url,
        dueMs,
        overdue: dueMs <= win.toMs,
      });
    }
  }
  out.sort((a, b) => a.dueMs - b.dueMs || codeUnitCompare(a.itemId, b.itemId));
  return { due: out, snapshotRows };
}
