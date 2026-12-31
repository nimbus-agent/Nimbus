import { describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { buildDataLane } from "./__fixtures__/data-brief.ts";
import { buildRecord } from "./__fixtures__/record-builder.ts";
import { eraseIncidentDataForService } from "./incident-erasure.ts";
import type { ChangeCandidate, IncidentRecordV1 } from "./incident-record-types.ts";
import { upsertIncidentRecord } from "./incident-store.ts";
import { citedServicesOf, freshnessOf } from "./record-provenance.ts";

describe("citedServicesOf and the dbt tests", () => {
  const base = buildDataLane();

  test("a record that lists dbt tests cites dbt", () => {
    expect(citedServicesOf({ ...buildRecord(), data: base })).toContain("dbt");
  });

  test("a size cut that emptied the list but kept a positive total still cites dbt (erasure must find it)", () => {
    const cut = {
      ...base,
      orchestration: [],
      prs: [],
      dbtTests: [],
      totals: { ...base.totals, dbtTests: 3 },
    };
    expect(citedServicesOf({ ...buildRecord(), data: cut })).toContain("dbt");
  });

  test("a recorded zero total and a record with no dbt field do not cite dbt", () => {
    const none = {
      ...base,
      orchestration: [],
      prs: [],
      dbtTests: [],
      totals: { ...base.totals, dbtTests: 0 },
    };
    expect(citedServicesOf({ ...buildRecord(), data: none })).not.toContain("dbt");
    const { dbtTests: _d, ...old } = none;
    const { dbtTests: _t, ...totals } = old.totals;
    expect(citedServicesOf({ ...buildRecord(), data: { ...old, totals } })).not.toContain("dbt");
  });
});

describe("the candidates' tools", () => {
  const view = { id: "x", title: "x", url: null };
  const candidate: ChangeCandidate = {
    group: "dependency",
    service: "ledger",
    deployment: {
      ...view,
      provider: "jenkins",
      environment: "prod",
      sha: "",
      ref: "",
      startedAtMs: 1,
      finishedAtMs: null,
      conclusion: "success",
      minutesBeforeOpen: 1,
    },
    runIdKnown: true,
    pr: {
      ...view,
      service: "github",
      mergedAtMs: null,
      additions: null,
      deletions: null,
      changedFiles: null,
      rule: "merge_commit_sha",
    },
    ci: {
      ...view,
      service: "circleci",
      conclusion: null,
      atMs: 1,
      rule: "graph:built_by",
    },
    reasons: [
      { code: "last_before_alert", minutes: 1 },
      { code: "new_errors_after_start", total: 1, errors: [{ ...view, firstSeenMs: 1 }] },
    ],
  };
  const base = buildRecord();
  const record: IncidentRecordV1 = {
    ...base,
    change: {
      ...base.change,
      candidates: { items: [candidate], ownTotal: 0, dependencyTotal: 1 },
    },
  };

  test.each(["jenkins", "github", "circleci", "sentry"])(
    "removing %s erases a record that quotes it only in a candidate",
    (service) => {
      expect(citedServicesOf(base)).not.toContain(service);
      const db = createMemoryIndexDb();
      upsertIncidentRecord(db, {
        record,
        markdown: "md",
        recordSha256: "h",
        citedServices: citedServicesOf(record),
        nowMs: 1,
      });
      expect(eraseIncidentDataForService(db, service).recordsDeleted).toBe(1);
      db.close();
    },
  );

  test("their freshness is shown too", () => {
    const db = createMemoryIndexDb();
    const services = freshnessOf(db, record, 1, null).rows.map((r) => r.service);
    expect(services).toEqual(expect.arrayContaining(["circleci", "github", "sentry"]));
    // It reports the deployment; no connector brings its runs.
    expect(services).not.toContain("jenkins");
    db.close();
  });
});
