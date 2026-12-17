// Phase 12 slice 5 (T9): which indexed finding a `security.triage` names. An item id, `item:<id>`, or a
// brief `groupKey` with exactly one triageable member; anything else is refused before any request.
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { freshDb, NOW, snyk } from "../../agents/_lib/__fixtures__/security-seed.ts";
import { dbRun } from "../../db/write.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { resolveTriageFinding } from "./resolve-finding.ts";

let db: Database;
beforeEach(() => {
  db = freshDb();
});
afterEach(() => {
  db.close();
});

function seed(
  service: string,
  type: string,
  externalId: string,
  metadata: Record<string, unknown>,
): void {
  upsertIndexedItem(db, {
    service,
    type,
    externalId,
    title: `${service} ${externalId}`,
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata,
  });
}

const SEMGREP_META = {
  severity: "high",
  status: "open",
  repository_url: "https://github.com/acme/pay",
  file_path: "src/db.ts",
  rule_name: "sqli",
  line: 4,
  finding_id: 42,
  issue_type: "sast",
};

describe("resolveTriageFinding", () => {
  test("an item id and the same id as item:<id> resolve to the Semgrep target and its tool input", () => {
    seed("semgrep", "finding", "abc", SEMGREP_META);
    for (const finding of ["semgrep:abc", "item:semgrep:abc"]) {
      const out = resolveTriageFinding(db, finding, {});
      expect(out, finding).toMatchObject({
        ok: true,
        itemId: "semgrep:abc",
        targetKey: "semgrep:finding",
        actionType: "semgrep.finding.triage",
        input: { findingId: 42, issue_type: "sast" },
      });
    }
  });

  test("a suppressed or resolved finding is still found by its item id (so it can be reopened)", () => {
    seed("semgrep", "finding", "gone", { ...SEMGREP_META, status: "fixed", line: 9 });
    seed("semgrep", "finding", "muted", { ...SEMGREP_META, status: "ignored", line: 10 });
    const statuses = db
      .query("SELECT item_id, status FROM security_finding ORDER BY item_id")
      .all() as { item_id: string; status: string }[];
    expect(statuses).toEqual([
      { item_id: "semgrep:gone", status: "resolved" },
      { item_id: "semgrep:muted", status: "suppressed" },
    ]);
    expect(resolveTriageFinding(db, "semgrep:gone", {})).toMatchObject({ ok: true });
    expect(resolveTriageFinding(db, "semgrep:muted", {})).toMatchObject({ ok: true });
  });

  test("an unknown id or group key is refused", () => {
    expect(resolveTriageFinding(db, "semgrep:nope", {})).toEqual({
      ok: false,
      reason: "no finding or finding group semgrep:nope is in the index",
    });
    expect(resolveTriageFinding(db, "item:semgrep:nope", {})).toEqual({
      ok: false,
      reason: "no finding semgrep:nope is in the index",
    });
  });

  test("a Semgrep finding with no finding id is refused: re-sync first", () => {
    seed("semgrep", "finding", "old", { ...SEMGREP_META, finding_id: null });
    expect(resolveTriageFinding(db, "semgrep:old", {})).toMatchObject({
      ok: false,
      itemId: "semgrep:old",
      actionType: "semgrep.finding.triage",
      reason: "this Semgrep finding carries no finding id: re-sync this Semgrep deployment first",
    });
  });

  test("a non-triageable item: a Snyk vuln, and a SonarQube BUG and CODE_SMELL issue", () => {
    snyk(db, { id: "S1" });
    expect(resolveTriageFinding(db, "snyk:S1", {})).toMatchObject({
      ok: false,
      itemId: "snyk:S1",
      reason: expect.stringContaining("not a finding Nimbus can triage"),
    });
    for (const type of ["BUG", "CODE_SMELL"]) {
      seed("sonarqube", "code_issue", `AX-${type}`, { type, severity: "MAJOR", status: "OPEN" });
      expect(resolveTriageFinding(db, `sonarqube:AX-${type}`, {}), type).toMatchObject({
        ok: false,
        actionType: "sonarqube.issue.transition",
        reason: "only a SonarQube VULNERABILITY issue is a security finding to triage",
      });
    }
  });

  test("the other three targets build their identifying input", () => {
    seed("sonarqube", "code_issue", "AX-1", { type: "VULNERABILITY", severity: "MAJOR" });
    seed("sonarqube", "security_hotspot", "HS-1", { key: "HS-1", status: "TO_REVIEW" });
    seed("gitguardian", "secret_incident", "77", { status: "TRIGGERED" });
    expect(resolveTriageFinding(db, "sonarqube:AX-1", {})).toMatchObject({
      ok: true,
      actionType: "sonarqube.issue.transition",
      input: { issueKey: "AX-1" },
    });
    expect(resolveTriageFinding(db, "sonarqube:HS-1", {})).toMatchObject({
      ok: true,
      targetKey: "sonarqube:security_hotspot",
      actionType: "sonarqube.hotspot.change_status",
      input: { hotspotKey: "HS-1" },
    });
    expect(resolveTriageFinding(db, "gitguardian:77", {})).toMatchObject({
      ok: true,
      actionType: "gitguardian.incident.set_status",
      input: { id: 77 },
    });
  });

  test("a one-member group key resolves to its member", () => {
    seed("semgrep", "finding", "abc", SEMGREP_META);
    const key = "github:acme/pay|src/db.ts|sqli|4";
    expect(resolveTriageFinding(db, key, {})).toMatchObject({
      ok: true,
      itemId: "semgrep:abc",
      input: { findingId: 42 },
    });
  });

  test("a group key with two triageable members is refused, listing both ids", () => {
    seed("semgrep", "finding", "a", SEMGREP_META);
    seed("semgrep", "finding", "b", { ...SEMGREP_META, finding_id: 43 });
    const out = resolveTriageFinding(db, "github:acme/pay|src/db.ts|sqli|4", {});
    expect(out).toEqual({
      ok: false,
      reason:
        "finding group github:acme/pay|src/db.ts|sqli|4 names 2 findings that can be triaged (semgrep:a, semgrep:b); triage one by its item id",
    });
  });

  test("a group key whose members cannot be triaged is refused, listing them", () => {
    snyk(db, { id: "S1", cve: "CVE-2024-1" });
    const out = resolveTriageFinding(db, "CVE-2024-1|npm:lodash|github:acme/pay", {});
    expect(out).toEqual({
      ok: false,
      reason: "no finding in group CVE-2024-1|npm:lodash|github:acme/pay can be triaged (snyk:S1)",
    });
  });

  test("a group key matches only a group of open or suppressed findings (a resolved one is named by its item id)", () => {
    seed("semgrep", "finding", "abc", { ...SEMGREP_META, status: "fixed" });
    expect(resolveTriageFinding(db, "github:acme/pay|src/db.ts|sqli|4", {})).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no finding or finding group"),
    });
  });

  test("two group keys that differ only by hidden characters are refused, listing both, never picked", () => {
    seed("semgrep", "finding", "a", SEMGREP_META);
    seed("semgrep", "finding", "b", { ...SEMGREP_META, rule_name: "sq\u200Bli", finding_id: 43 });
    const out = resolveTriageFinding(db, "github:acme/pay|src/db.ts|sqli|4", {});
    expect(out).toEqual({
      ok: false,
      reason: expect.stringContaining("names 2 finding groups"),
    });
    if (out.ok) throw new Error("resolved");
    expect(out.reason).toContain(JSON.stringify("github:acme/pay|src/db.ts|sq\u200Bli|4"));
    expect(out.reason).toContain(JSON.stringify("github:acme/pay|src/db.ts|sqli|4"));
  });

  test("an item id printed stripped of a control or format character still resolves, as itself and as item:<id>", () => {
    seed("semgrep", "finding", "ab\u0007c\u202E", SEMGREP_META);
    for (const finding of ["semgrep:abc", "item:semgrep:abc"]) {
      expect(resolveTriageFinding(db, finding, {}), finding).toMatchObject({
        ok: true,
        itemId: "semgrep:ab\u0007c\u202E",
        input: { findingId: 42 },
      });
    }
  });

  test("a printed item id that two stored ids strip to is refused, listing both", () => {
    seed("semgrep", "finding", "ab\u0007c", SEMGREP_META);
    seed("semgrep", "finding", "a\u200Bbc", { ...SEMGREP_META, finding_id: 43 });
    const out = resolveTriageFinding(db, "semgrep:abc", {});
    expect(out).toEqual({
      ok: false,
      reason: `semgrep:abc names 2 findings (${JSON.stringify("semgrep:ab\u0007c")}, ${JSON.stringify("semgrep:a\u200Bbc")}); they differ only by hidden characters`,
    });
  });

  test("a group key wins over an item id that only strips to the same text", () => {
    seed("semgrep", "finding", "abc", SEMGREP_META);
    // An item whose id, stripped of its BEL, spells the group key exactly.
    seed("github", "pull_request", "acme/pay|src/db.ts|sq\u0007li|4", {});
    expect(resolveTriageFinding(db, "github:acme/pay|src/db.ts|sqli|4", {})).toMatchObject({
      ok: true,
      itemId: "semgrep:abc",
    });
  });

  test("an exact item id wins over a stripped match", () => {
    seed("semgrep", "finding", "abc", SEMGREP_META);
    seed("semgrep", "finding", "ab\u0007c", { ...SEMGREP_META, finding_id: 43 });
    expect(resolveTriageFinding(db, "semgrep:abc", {})).toMatchObject({
      ok: true,
      itemId: "semgrep:abc",
    });
  });

  test("metadata that is not an object reads as empty (no throw)", () => {
    seed("semgrep", "finding", "raw", SEMGREP_META);
    dbRun(db, "UPDATE item SET metadata = ? WHERE id = ?", ["[1,2]", "semgrep:raw"]);
    expect(resolveTriageFinding(db, "semgrep:raw", {})).toMatchObject({ ok: false });
    dbRun(db, "UPDATE item SET metadata = ? WHERE id = ?", ["{bad", "semgrep:raw"]);
    expect(resolveTriageFinding(db, "semgrep:raw", {})).toMatchObject({ ok: false });
  });
});
