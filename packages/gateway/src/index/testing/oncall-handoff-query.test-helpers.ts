import type { Database } from "bun:sqlite";
import {
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../../connectors/connector-sync-test-helpers.ts";
import { mapJsmAlertToItem } from "../../connectors/jsm-alert-mapping.ts";
import { upsertOncallShift } from "../../connectors/oncall-shift-items.ts";
import { syncPagerdutyIncidentItems } from "../../connectors/pagerduty-sync.ts";

export const NOW = 1_800_000_000_000;
export const HOUR = 3_600_000;
export const SVC = "PSVC1";
export const iso = (ms: number): string => new Date(ms).toISOString();

type Pd = {
  id: string;
  status: "triggered" | "acknowledged" | "resolved";
  createdAt: number;
  changedAt?: number;
  service?: string;
};

/** Writes through the REAL PagerDuty writer, so the metadata keys are the ones a sync produces. */
export function pd(d: Database, row: Pd, syncedAt: number): void {
  syncPagerdutyIncidentItems(
    syncTestContext(d, EMPTY_NIMBUS_VAULT, "pagerduty"),
    [
      {
        id: row.id,
        title: `Incident ${row.id}`,
        status: row.status,
        urgency: "high",
        created_at: iso(row.createdAt),
        updated_at: iso(syncedAt),
        ...(row.changedAt === undefined ? {} : { last_status_change_at: iso(row.changedAt) }),
        html_url: `https://pd.example/${row.id}`,
        service: { id: row.service ?? SVC },
        priority: { name: "P1" },
      },
    ],
    "",
    syncedAt,
    new Map(),
  );
}

/** Writes through the REAL JSM alert mapper. */
export function alert(
  d: Database,
  a: { id: string; status: "open" | "closed"; createdAt: number; tags?: string[] },
  syncedAt: number,
): void {
  const row = mapJsmAlertToItem(
    {
      id: a.id,
      message: `Alert ${a.id}`,
      status: a.status,
      priority: "P2",
      acknowledged: false,
      createdAt: iso(a.createdAt),
      updatedAt: iso(syncedAt),
      tags: a.tags ?? [],
      ...(a.status === "closed" ? { report: { closeTime: 5 * 60_000 } } : {}),
    },
    { syncedAt },
  );
  if (row === null) throw new Error("alert did not map");
  syncTestContext(d, EMPTY_NIMBUS_VAULT, "jira").upsertItem(row);
}

export function shift(d: Database, over: Record<string, unknown> = {}): void {
  upsertOncallShift(
    syncTestContext(d, EMPTY_NIMBUS_VAULT, "pagerduty"),
    {
      source: "pagerduty",
      userId: "U1",
      userName: "Alice Ng",
      userEmail: null,
      policyId: "EP1",
      policyName: "Payments policy",
      level: 1,
      scheduleId: "S1",
      scheduleName: "Payments primary",
      startMs: NOW - 5 * HOUR,
      endMs: NOW + 3 * HOUR,
      serviceIds: [SVC],
      serviceNames: ["checkout"],
      serviceMapComplete: true,
      isMe: true,
      url: null,
      ...over,
    } as Parameters<typeof upsertOncallShift>[1],
    NOW - 60_000,
  );
}

export function codes(r: { gaps: Array<{ code: string }> }): string[] {
  return r.gaps.map((g) => g.code);
}
