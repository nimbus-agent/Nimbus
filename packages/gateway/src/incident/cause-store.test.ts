import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { buildRecord } from "./__fixtures__/record-builder.ts";
import { type CauseMark, causeOf, clearCause, setCause } from "./cause-store.ts";
import {
  eraseIncidentRecordsForService,
  pruneIncidentRecords,
  upsertIncidentRecord,
} from "./incident-store.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

const record = (d: Database, sha = "h1", itemId = "pagerduty:PD1"): string =>
  upsertIncidentRecord(d, {
    record: buildRecord({ itemId }),
    markdown: "md",
    recordSha256: sha,
    citedServices: ["pagerduty"],
    nowMs: 5_000,
  }).recordId;

const DEPLOYMENT: CauseMark = {
  verdict: "deployment",
  deploymentId: "argocd:dep-9",
  recordVersion: 2,
  decidedAtMs: 7_000,
};
const NONE: CauseMark = { verdict: "none", recordVersion: 1, decidedAtMs: 8_000 };

describe("the owner's mark", () => {
  test("is set, replaced, read and removed", () => {
    const d = db();
    const id = record(d);
    expect(causeOf(d, id)).toBeNull();
    setCause(d, id, DEPLOYMENT);
    expect(causeOf(d, id)).toEqual(DEPLOYMENT);
    setCause(d, id, NONE);
    expect(causeOf(d, id)).toEqual(NONE);
    expect(clearCause(d, id)).toBe(true);
    expect(clearCause(d, id)).toBe(false);
    expect(causeOf(d, id)).toBeNull();
  });

  test("the table takes no deployment without an id and no other verdict with one", () => {
    const d = db();
    const id = record(d);
    const insert = (verdict: string, deployment: string | null) => () =>
      d.run("INSERT INTO incident_cause VALUES (?, 1, ?, ?, 1)", [id, verdict, deployment]);
    expect(insert("deployment", null)).toThrow("CHECK");
    expect(insert("none", "argocd:dep-9")).toThrow("CHECK");
    expect(insert("maybe", null)).toThrow("CHECK");
  });

  test("a new version of the record keeps it", () => {
    const d = db();
    d.run("PRAGMA foreign_keys = ON");
    const id = record(d);
    setCause(d, id, DEPLOYMENT);
    expect(record(d, "h2")).toBe(id);
    expect(causeOf(d, id)).toEqual(DEPLOYMENT);
  });
});

describe("the mark goes with its record, also with foreign keys off", () => {
  const removals: [string, (d: Database) => unknown][] = [
    ["retention", (d) => pruneIncidentRecords(d, Number.MAX_SAFE_INTEGER)],
    ["erasing a service", (d) => eraseIncidentRecordsForService(d, "pagerduty")],
  ];
  test.each(removals)("%s: the record made again has none", (_name, remove) => {
    const d = db();
    d.run("PRAGMA foreign_keys = OFF");
    const id = record(d);
    setCause(d, id, DEPLOYMENT);
    remove(d);
    expect(record(d)).toBe(id);
    expect(causeOf(d, id)).toBeNull();
  });

  test("erasing the deployment's service removes the mark of a record that does not cite it", () => {
    const d = db();
    const id = record(d);
    const other = record(d, "h1", "pagerduty:PD2");
    setCause(d, id, DEPLOYMENT);
    setCause(d, other, { ...DEPLOYMENT, deploymentId: "argocd-two:dep-9" });
    expect(eraseIncidentRecordsForService(d, "argocd").recordIds).toEqual([]);
    expect(causeOf(d, id)).toBeNull();
    expect(causeOf(d, other)).not.toBeNull();
  });
});
