import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { HOUR, resolverFor, serviceConfig, T0 } from "../__fixtures__/index-writers.ts";
import { buildRecord } from "../__fixtures__/record-builder.ts";
import {
  writeJsmAlert,
  writePagerdutyIncident,
  writePrometheusAlert,
  writeSentryIssue,
} from "../__fixtures__/trigger-writers.ts";
import { type AlertDecisionState, storeDecision } from "../alert-decision-store.ts";
import { incidentIdFor } from "../incident-id.ts";
import { upsertIncidentRecord } from "../incident-store.ts";
import { priorLane, priorOrder, skippedPrior } from "./prior.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

const cfg = serviceConfig();
const other = serviceConfig({
  serviceId: "checkout",
  repos: [{ provider: "github", providerId: "acme/checkout" }],
  pagerdutyServices: ["PSVC2"],
  jsmAlertTags: ["checkout"],
  sentryProjects: ["checkout-api"],
  dataModels: [],
});
const resolver = resolverFor(cfg, other);
const OPEN = T0 + 10 * HOUR;

describe("lane 4, prior incidents", () => {
  test("same-service earlier triggers of every kind, newest first, trigger and later ones excluded", () => {
    const d = db();
    const trig = writePagerdutyIncident(d, { id: "NOW", openedAtMs: OPEN }, resolver);
    const pd = writePagerdutyIncident(
      d,
      { id: "OLD1", openedAtMs: T0 + HOUR, status: "resolved", resolvedAtMs: T0 + 2 * HOUR },
      resolver,
    );
    const jsm = writeJsmAlert(
      d,
      { id: "A1", openedAtMs: T0 + 3 * HOUR, tags: ["payments"] },
      resolver,
    );
    const sentry = writeSentryIssue(
      d,
      { id: "S1", firstSeenMs: T0 + 5 * HOUR, project: "payments-api" },
      resolver,
    );
    writePagerdutyIncident(d, { id: "LATER", openedAtMs: OPEN + HOUR }, resolver);
    writePagerdutyIncident(
      d,
      { id: "ELSE", openedAtMs: T0, pagerdutyServiceId: "PSVC2" },
      resolver,
    );
    const r = priorLane(d, { service: "payment-service", triggerItemId: trig, openedAtMs: OPEN });
    expect(r.lane.incidents.map((i) => i.id)).toEqual([sentry, jsm, pd]);
    expect(r.lane.total).toBe(3);
    expect(r.lane.incidents.every((i) => i.rule === "same_service_prior")).toBe(true);
    expect(r.lane.incidents[2]).toMatchObject({
      status: "closed",
      closedAtMs: T0 + 2 * HOUR,
      closedBasis: "provider",
      openedAtMs: T0 + HOUR,
    });
    expect(r.gaps[0]?.detail).toContain("How any earlier incident was resolved is absent");
  });

  test("cap 10 with the true total, and a legacy resolved row reads closed with no time", () => {
    const d = db();
    for (let i = 0; i < 13; i += 1) {
      writePagerdutyIncident(d, { id: `P${String(i)}`, openedAtMs: T0 + i * 1000 }, resolver);
    }
    const old = writePagerdutyIncident(
      d,
      { id: "LEGACY", openedAtMs: T0 - HOUR, status: "resolved", resolvedAtMs: T0 },
      resolver,
    );
    d.run("UPDATE item SET metadata = json_remove(metadata, '$.resolved_at_ms') WHERE id = ?", [
      old,
    ]);
    const r = priorLane(d, {
      service: "payment-service",
      triggerItemId: "pagerduty:x",
      openedAtMs: OPEN,
    });
    expect(r.lane.total).toBe(14);
    expect(r.lane.incidents).toHaveLength(10);
    const all = priorLane(d, {
      service: "payment-service",
      triggerItemId: "pagerduty:x",
      openedAtMs: T0,
    });
    const legacy = all.lane.incidents.find((i) => i.id === old);
    expect(legacy).toMatchObject({ status: "closed", closedAtMs: null, closedBasis: "none" });
  });

  test("of the monitoring alerts only one that is an incident of its own counts", () => {
    const d = db();
    const write = (id: string, state: AlertDecisionState | null): string => {
      const itemId = writePrometheusAlert(d, { id, openedAtMs: T0 + HOUR }, resolver);
      if (state !== null) {
        const recordItemId = state === "own" ? itemId : null;
        storeDecision(
          d,
          { itemId, state, boundService: "payment-service", openedAtMs: T0 + HOUR, recordItemId },
          T0,
        );
      }
      return itemId;
    };
    const own = write("own", "own");
    const shown = write("shown", null); // a warning whose record the owner asked for
    upsertIncidentRecord(d, {
      record: buildRecord({ itemId: shown, service: "prometheus" }),
      markdown: "md",
      recordSha256: "h",
      citedServices: ["prometheus"],
      nowMs: T0,
    });
    for (const state of ["waiting", "joined", "skipped"] as const) write(state, state);
    write("undecided", null);
    const { lane } = priorLane(d, {
      service: "payment-service",
      triggerItemId: "pagerduty:x",
      openedAtMs: OPEN,
    });
    expect(lane.incidents.map((i) => i.id)).toEqual([own, shown]);
    expect(lane.total).toBe(2);
  });

  test("a service with no earlier trigger says so; the order is total (ties end in the id)", () => {
    const d = db();
    const r = priorLane(d, {
      service: "payment-service",
      triggerItemId: "pagerduty:x",
      openedAtMs: OPEN,
    });
    expect(r.lane).toEqual({ skipped: null, total: 0, incidents: [] });
    expect(r.gaps.some((g) => g.detail.includes("No earlier trigger"))).toBe(true);
    for (const id of ["B", "A", "C"]) {
      writePagerdutyIncident(d, { id, openedAtMs: T0 }, resolver);
    }
    const tied = priorLane(d, {
      service: "payment-service",
      triggerItemId: "pagerduty:x",
      openedAtMs: OPEN,
    });
    expect(tied.lane.incidents.map((i) => i.id)).toEqual([
      "pagerduty:A",
      "pagerduty:B",
      "pagerduty:C",
    ]);
  });

  test("the entity scan plan is recorded: a scan of the entity type, served by the unique (type, external_id) index", () => {
    const d = db();
    const plan = (
      d
        .query(
          `EXPLAIN QUERY PLAN SELECT e.id FROM graph_entity e JOIN item i ON i.id = e.external_id
            WHERE e.type IN ('incident','alert') AND CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata, '$.affectedService') END = 'x'`,
        )
        .all() as { detail: string }[]
    )
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toContain("graph_entity");
  });

  test("skippedPrior carries the reason", () => {
    expect(skippedPrior("unbound").lane).toEqual({ skipped: "unbound", total: 0, incidents: [] });
  });
});

describe("priorOrder", () => {
  test("newest first, then by id; an unknown open time sorts as zero", () => {
    expect(priorOrder({ id: "a", openedAtMs: 1 }, { id: "b", openedAtMs: 2 })).toBeGreaterThan(0);
    expect(priorOrder({ id: "a", openedAtMs: 2 }, { id: "b", openedAtMs: 2 })).toBeLessThan(0);
    expect(priorOrder({ id: "a", openedAtMs: null }, { id: "b", openedAtMs: null })).toBeLessThan(
      0,
    );
    expect(priorOrder({ id: "a", openedAtMs: null }, { id: "b", openedAtMs: 5 })).toBeGreaterThan(
      0,
    );
    expect(priorOrder({ id: "a", openedAtMs: 5 }, { id: "b", openedAtMs: null })).toBeLessThan(0);
  });
});

describe("lane 4 counts what Nimbus executed for an earlier incident (IC5a)", () => {
  test("actions is the number of executed proposals of that earlier incident's record, else 0", () => {
    const d = db();
    const trig = writePagerdutyIncident(d, { id: "NOW", openedAtMs: OPEN }, resolver);
    const pd = writePagerdutyIncident(d, { id: "OLD1", openedAtMs: T0 + HOUR }, resolver);
    const pd2 = writePagerdutyIncident(d, { id: "OLD2", openedAtMs: T0 + 2 * HOUR }, resolver);
    const recordId = incidentIdFor(pd);
    const insert = (id: string, status: string, rec: string): void => {
      d.run(
        `INSERT INTO incident_proposal (id, record_id, record_version, kind, tool_id, input_json, evidence_json,
           confidence, reversibility, status, created_at_ms, expires_at_ms, updated_at_ms)
         VALUES (?, ?, 1, 'close', 't', '{}', '{}', NULL, 'unknown', ?, 1, 2, 1)`,
        [id, rec, status],
      );
    };
    insert("prp_0000000000000001", "executed", recordId);
    insert("prp_0000000000000002", "executed", recordId);
    insert("prp_0000000000000003", "denied", recordId);
    const r = priorLane(d, {
      service: "payment-service",
      triggerItemId: trig,
      openedAtMs: OPEN,
    });
    const byId = new Map(r.lane.incidents.map((i) => [i.id, i.actions]));
    expect(byId.get(pd)).toBe(2);
    expect(byId.get(pd2)).toBe(0);
  });
});
