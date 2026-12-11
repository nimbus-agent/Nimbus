import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { upsertOncallShift } from "../connectors/oncall-shift-items.ts";
import { syncPagerdutyIncidentItems } from "../connectors/pagerduty-sync.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../metrics/dora-config.ts";
import { buildStatuspageModel, STATUSPAGE_MAX_SERVICES } from "./statuspage-model.ts";

const NOW = Date.UTC(2026, 10, 16, 9, 0);
const HOUR = 3_600_000;

let db: Database;
beforeEach(() => {
  db = createMemoryIndexDb();
});
afterEach(() => db.close());

function config(serviceId: string, over: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    serviceId,
    repos: [],
    pagerdutyServices: [],
    deployWorkflowPattern: /^Deploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
    ...over,
  };
}

function configs(...c: ServiceConfig[]): ReadonlyMap<string, ServiceConfig> {
  return new Map(c.map((x) => [x.serviceId, x]));
}

function pdIncident(
  id: string,
  over: { status?: string; service?: string; title?: string; createdMs?: number } = {},
): Record<string, unknown> {
  const created = new Date(over.createdMs ?? NOW - 2 * HOUR).toISOString();
  return {
    id,
    title: over.title ?? "Checkout is down",
    status: over.status ?? "triggered",
    urgency: "high",
    created_at: created,
    updated_at: created,
    last_status_change_at: created,
    html_url: `https://acme.pagerduty.com/incidents/${id}`,
    service: { id: over.service ?? "PSVC1" },
    priority: { name: "P1" },
    assignments: [{ assignee: { id: "U1", email: "alice@example.com", summary: "Alice" } }],
  };
}

function seedPagerduty(rows: Record<string, unknown>[]): void {
  const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "pagerduty");
  syncPagerdutyIncidentItems(ctx, rows, "", NOW, new Map());
  db.run("INSERT OR REPLACE INTO sync_state (connector_id, last_sync_at) VALUES (?, ?)", [
    "pagerduty",
    NOW - 10 * 60_000,
  ]);
}

function seedShift(name: string, email: string | null): void {
  upsertOncallShift(
    syncTestContext(db, EMPTY_NIMBUS_VAULT, "pagerduty"),
    {
      source: "pagerduty",
      userId: `U-${name}`,
      userName: name,
      userEmail: email,
      policyId: "EP1",
      policyName: "Payments policy",
      level: 1,
      scheduleId: "S1",
      scheduleName: "Payments primary",
      startMs: NOW - HOUR,
      endMs: NOW + HOUR,
      serviceIds: ["PSVC1"],
      serviceNames: ["payments"],
      serviceMapComplete: true,
      isMe: true,
      url: null,
    },
    NOW,
  );
}

describe("buildStatuspageModel: refusals and gaps", () => {
  test("a link that is not http(s), or not a URL at all, is never emitted", () => {
    seedPagerduty([
      { ...pdIncident("PA1"), html_url: "ftp://files.example.com/x" },
      { ...pdIncident("PA2"), html_url: "not a url" },
      pdIncident("PA3"),
    ]);
    const m = buildStatuspageModel(db, {
      nowMs: NOW,
      serviceConfigs: configs(),
      links: true,
    });
    const byRef = new Map(m.incidents.items.map((i) => [i.ref, i]));
    expect(byRef.size).toBe(3);
    expect(byRef.get("PA1")).not.toHaveProperty("url");
    expect(byRef.get("PA2")).not.toHaveProperty("url");
    expect(byRef.get("PA3")?.url).toBe("https://acme.pagerduty.com/incidents/PA3");
  });

  test("more services than the cap are all listed but only the first are scored, and it says so", () => {
    const many = Array.from({ length: STATUSPAGE_MAX_SERVICES + 1 }, (_, i) =>
      config(`svc-${String(i).padStart(3, "0")}`),
    );
    const m = buildStatuspageModel(db, { nowMs: NOW, serviceConfigs: configs(...many) });
    expect(m.options.services).toHaveLength(STATUSPAGE_MAX_SERVICES + 1);
    expect(m.gaps).toContain(
      `Only the first ${String(STATUSPAGE_MAX_SERVICES)} services are scored.`,
    );
    expect(m.dora.rows).toHaveLength(STATUSPAGE_MAX_SERVICES);
  });

  test("a shift read more than an hour before now is flagged as possibly changed", () => {
    seedShift("Alice Ng", null);
    const fresh = buildStatuspageModel(db, { nowMs: NOW, serviceConfigs: configs() });
    expect(fresh.gaps.join("\n")).not.toContain("more than an hour old");
    const later = buildStatuspageModel(db, { nowMs: NOW + 90 * 60_000, serviceConfigs: configs() });
    expect(later.onCall.sources[0]?.stale).toBe(true);
    expect(later.gaps).toContain(
      "On-call data is more than an hour old; the shift may have changed.",
    );
  });
});
