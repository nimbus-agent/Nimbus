// Static rule D61 (Phase 12, invariant I75): the record of a security threat is read through one file only.
import { describe, expect, test } from "bun:test";
import { checkThreatRecords } from "./threat-records.ts";

const G = "packages/gateway/src/";
const rulesOf = (path: string, contents: string): string[] =>
  checkThreatRecords([{ relPath: G + path, contents }]).map((v) => v.rule);

describe("D61 - the record of a security threat is read through one file only", () => {
  test.each([
    ["incident/handoff-records.ts", "SELECT id FROM incident_record"],
    ["agents/_lib/x.ts", 'db.query("SELECT 1 FROM incident_record LIMIT 1")'],
    ["ipc/x.ts", "JOIN incident_record r ON r.id = p.record_id"],
    ["ipc/x.ts", "SELECT record_json FROM incident_record_version WHERE record_id = ?"],
  ])("%s may not name the table: %s", (path, sql) => {
    expect(rulesOf(path, sql)).toEqual(["incident-record-read"]);
    expect(rulesOf(path, `// ${sql}`)).toEqual([]);
    expect(rulesOf(path.replace(".ts", ".test.ts"), sql)).toEqual([]);
    expect(rulesOf(`incident/testing/x.ts`, sql)).toEqual([]);
    expect(rulesOf(`incident/__fixtures__/x.ts`, sql)).toEqual([]);
  });

  test.each([
    ["incident/incident-store.ts", "UPDATE incident_record SET checked_at_ms = ?"],
    ["incident/outage-records.ts", "(SELECT * FROM incident_record WHERE x)"],
    ["incident/owner-records.ts", "SELECT id FROM incident_record WHERE id = ?"],
    ["incident/incident-selection.ts", "FROM incident_record WHERE trigger_service = ?"],
    ["incident/threat-selection.ts", "FROM incident_record WHERE trigger_service = ?"],
    ["incident-update/scribe.ts", "SELECT 1 FROM incident_record_version WHERE record_id = ?"],
    ["index/incident-record-v100-sql.ts", "CREATE TABLE incident_record ("],
    ["index/x.ts", "const incident_records = 1; incident_record_link"],
  ])("%s may: %s", (path, sql) => {
    expect(rulesOf(path, sql)).toEqual([]);
  });

  test("only the owner's doors open the file that knows threats", () => {
    const opens = 'import { listOwnerRecords } from "../incident/owner-records.ts";';
    expect(rulesOf("ipc/http-server/incident-read.ts", opens)).toEqual(["threat-record-door"]);
    expect(rulesOf("agents/_lib/x.ts", 'await import("./owner-records.ts")')).toEqual([
      "threat-record-door",
    ]);
    expect(rulesOf("ipc/incident-rpc/list.ts", opens)).toEqual([]);
    expect(rulesOf("agents/_lib/security-incident-ref.ts", opens)).toEqual([]);
  });
});
