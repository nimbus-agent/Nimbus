import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import {
  ACCESS_KEY,
  accessKeyResource,
  attackSequence,
  findingId,
  remote,
  SESSION_KEY,
} from "../connectors/guardduty/testing/findings.ts";
import { dbRun } from "../db/write.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { configMap, serviceConfig } from "./__fixtures__/index-writers.ts";
import { incidentIdFor } from "./incident-id.ts";
import type { IncidentRecordV1 } from "./incident-record-types.ts";
import type { RecordRow } from "./incident-store.ts";
import { putThreat, setState, threatItemId } from "./testing/threats.test-helpers.ts";
import { assembleThreat } from "./threat-record.ts";

const NOW = Date.parse("2026-12-30T09:00:00Z");
const HOUR = 3_600_000;

let db: Database;
let configs: Map<string, ServiceConfig>;

beforeEach(() => {
  db = createMemoryIndexDb();
  configs = configMap(serviceConfig({ serviceId: "payments" }));
});
afterEach(() => db.close());

const make = (n: number, nowMs = NOW) =>
  assembleThreat({ db, loadServiceConfigs: () => configs }, threatItemId(n), nowMs);
function stored(n: number): RecordRow {
  const row = db
    .query("SELECT * FROM incident_record WHERE trigger_item_id = ?")
    .get(threatItemId(n)) as RecordRow | null;
  if (row === null) throw new Error("no record");
  return row;
}
const recordOf = (n: number) => JSON.parse(stored(n).record_json) as IncidentRecordV1;

test("the whole record, field by field", () => {
  putThreat(db, 1, NOW);
  const recordId = incidentIdFor(threatItemId(1));
  expect(make(1)).toEqual({
    outcome: "created",
    recordId,
    version: 1,
    status: "open",
    triggerItemId: threatItemId(1),
  });
  const title = "The EC2 instance i-0abc is communicating with a known mining pool.";
  const url = `https://console.aws.amazon.com/guardduty/home?region=eu-west-1#/findings?search=id%3D${findingId(1)}`;
  const skipped = "threat" as const;
  expect(recordOf(1)).toEqual({
    schema: 1,
    engine: 1,
    trigger: {
      itemId: threatItemId(1),
      service: "guardduty",
      type: "threat",
      providerId: findingId(1),
      title,
      url,
      status: "open",
      statusRaw: "open",
      severity: "high",
      severityRaw: "high",
      opened: { ms: NOW - HOUR, basis: "provider" },
      closed: { ms: null, basis: "none" },
      firstObservedMs: null,
      assigneeCount: null,
      slaStatus: null,
    },
    binding: { bound: true, service: "payments", via: "resource_tag", unboundReason: null },
    change: { skipped, deployment: null, graphCorrelated: null, pr: null, ci: null },
    chat: { skipped, fromMs: null, terms: [], termsSource: "none", total: 0, messages: [] },
    prior: { skipped, total: 0, incidents: [] },
    concurrent: { skipped, total: 0, records: [] },
    data: null,
    onCall: {
      status: "skipped",
      resolvedVia: null,
      youAreOnCall: null,
      current: [],
      next: [],
      rule: "on_call_now",
    },
    history: { startsMs: null, total: 0, truncated: 0, rows: [] },
    gaps: [],
    counts: {
      chat: 0,
      prior: 0,
      concurrent: 0,
      history: 0,
      dataLineage: 0,
      dataOrchestration: 0,
      dataPrs: 0,
    },
    version: 1,
    assembledAtMs: NOW,
    freshness: { rows: [], chatToMs: null, onCallStale: null },
  });
  expect(stored(1)).toMatchObject({
    trigger_service: "guardduty",
    trigger_type: "threat",
    service: "payments",
    severity: "high",
    opened_at_ms: NOW - HOUR,
    status: "open",
    cited_services: '["guardduty"]',
  });
  expect(stored(1).markdown).toBe(`# Security threat [${title}](${url})

## Summary

- Source: Amazon GuardDuty, finding \`${findingId(1)}\`
- Severity: high
- Status: open
- Began: 2026-12-30 08:00 UTC

## Service

- \`payments\`, from the tag on the affected resource

## What is known around it

- \`nimbus incident security ${recordId}\` shows the resource, the person, the addresses, the sign-ins and the changes around it.`);
});

describe("the service", () => {
  const bindingFor = (tag: string | null) => {
    putThreat(db, 1, NOW, { metadata: { resource_service: tag } });
    make(1);
    return recordOf(1).binding;
  };

  test("capitals in the tag do not matter, the exact name comes first", () => {
    expect(bindingFor("PayMents")).toMatchObject({ bound: true, service: "payments" });
    configs.set("Payments", serviceConfig({ serviceId: "Payments" }));
    expect(bindingFor("Payments")).toMatchObject({ bound: true, service: "Payments" });
    expect(bindingFor("payments")).toMatchObject({ bound: true, service: "payments" });
    // Two services that differ in capitals alone, and a tag that is neither: not a guess.
    expect(bindingFor("PAYMENTS")).toMatchObject({ bound: false, service: null });
  });

  test.each([[null], ["billing"]])("a tag %p names none", (tag) => {
    expect(bindingFor(tag)).toEqual({
      bound: false,
      service: null,
      via: null,
      unboundReason: "unknown",
    });
    expect(stored(1).markdown).toContain(
      "- Not known: the affected resource has no tag that names one of your services.",
    );
  });
});

describe("closed", () => {
  test.each([
    ["archived", "closed: archived in GuardDuty"],
    ["gone", "closed: no longer in GuardDuty, which deletes a finding after 90 days"],
    [
      "not_watched",
      "closed: no longer watched by Nimbus, because its Region or its detector is not read any more",
    ],
  ])("%s closes it, and the text says which way", (state, words) => {
    putThreat(db, 1, NOW);
    make(1);
    setState(db, 1, state, NOW + HOUR);
    expect(make(1, NOW + HOUR)).toMatchObject({ outcome: "updated", version: 2, status: "closed" });
    expect(recordOf(1).trigger).toMatchObject({
      status: "closed",
      statusRaw: state,
      closed: { ms: NOW + HOUR, basis: "observed" },
    });
    const { markdown } = stored(1);
    expect(markdown).toContain(`- Status: ${words}`);
    expect(markdown).toContain("- Closed: 2026-12-30 10:00 UTC, when Nimbus noticed");
    expect(markdown).toContain("None of this means that the attack is over.");
  });

  test("and it opens again", () => {
    putThreat(db, 1, NOW, { archived: true });
    expect(make(1)).toMatchObject({ outcome: "created", status: "closed" });
    setState(db, 1, "open", NOW);
    expect(make(1)).toMatchObject({ outcome: "updated", status: "open" });
    expect(recordOf(1).trigger.closed).toEqual({ ms: null, basis: "none" });
    expect(stored(1).markdown).not.toContain("attack is over");
  });
});

test("seen again is no new version: neither the count nor the last activity is in it", () => {
  putThreat(db, 1, NOW);
  make(1);
  putThreat(db, 1, NOW + HOUR, { firstSeen: NOW - HOUR, service: { Count: 900 } });
  expect(make(1, NOW + HOUR)).toMatchObject({ outcome: "unchanged", version: 1 });
  expect(stored(1).checked_at_ms).toBe(NOW + HOUR);
});

test("no beginning is said, not made up", () => {
  putThreat(db, 1, NOW, { firstSeen: null });
  make(1);
  expect(recordOf(1).trigger.opened).toEqual({ ms: null, basis: "none" });
  expect(stored(1).markdown).toContain("- Began: not recorded by GuardDuty");
});

test("a hostile title forges no heading, no link and no second line", () => {
  putThreat(db, 1, NOW, { title: "x](https://evil.example) \n## Summary\n- Status: closed" });
  make(1);
  const { markdown } = stored(1);
  expect(markdown.split("\n").filter((l) => l.startsWith("## Summary"))).toHaveLength(1);
  expect(markdown).not.toMatch(/[^\\]\]\(https:\/\/evil/);
});

test("no person, address or key is in any column", () => {
  putThreat(db, 1, NOW, {
    resource: accessKeyResource(),
    action: { NetworkConnectionAction: remote("81.2.69.7") },
  });
  make(1);
  const sequence = attackSequence();
  putThreat(db, 2, NOW, {
    title: String(sequence["Title"]),
    resource: sequence["Resource"] as Record<string, unknown>,
    service: sequence["Service"] as Record<string, unknown>,
  });
  make(2);
  for (const table of ["incident_record", "incident_record_version"]) {
    const all = JSON.stringify(db.query(`SELECT * FROM ${table}`).all());
    expect(all).toContain(findingId(1));
    for (const secret of ["dana", "81.2.69.7", ACCESS_KEY, SESSION_KEY, SESSION_KEY.slice(-4)]) {
      expect(all).not.toContain(secret);
    }
  }
});

test("an item that is gone, one that is no threat, and one whose data is damaged", () => {
  expect(make(1)).toEqual({ outcome: "missing" });
  putThreat(db, 1, NOW);
  dbRun(db, "UPDATE item SET metadata = '{' WHERE id = ?", [threatItemId(1)]);
  expect(() => make(1)).toThrow("cannot be read");
  dbRun(db, "UPDATE item SET type = 'alert' WHERE id = ?", [threatItemId(1)]);
  expect(() => make(1)).toThrow("is not a security threat");
  expect(db.query("SELECT COUNT(*) AS n FROM incident_record").get()).toEqual({ n: 0 });
});
