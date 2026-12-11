/**
 * Edge cases of the AD4 reader that `agent-door-proof.test.ts` (over its size baseline) does not reach: rows
 * whose escapes do not decode, the rejection reason of a listed row, the sub-step rows a `--proposer` filter
 * must drop, and lifecycle rows that are not objects. Rows go through the real `appendAuditEntry`.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { appendAuditEntry } from "../db/audit-chain.ts";
import { escapeUnverifiedLine } from "../engine/proposer-block.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { classifyAuditRow, listByDoor, proveByProposer } from "./agent-door-proof.ts";

const ID = `cap_${"1".padStart(32, "0")}`;
const T0 = 1_000_000;

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => db.close());

const gateRow = (label: string, extra = ""): string =>
  `{"action":{"type":"slack.message.post","proposer":{"door":"agent","captureId":"${ID}","label":${label},"labelSource":"declared"}${extra},"payload":{}}}`;

function audit(actionType: string, actionJson: string, hitlStatus = "approved", at = T0): void {
  appendAuditEntry(db, { actionType, hitlStatus, actionJson, timestamp: at, sessionId: "s" });
}

describe("classifyAuditRow - a string that does not decode is not a gateway-written row", () => {
  test("an invalid escape in the action type or the label makes a gate row an 'other' row", () => {
    // `\q` matches the regex's `\\.` but is not valid JSON, so the gateway cannot have written it
    const badType = `{"action":{"type":"a\\qb","proposer":{"door":"agent","captureId":"${ID}","label":null,"labelSource":"kit"},"payload":{}}}`;
    expect(classifyAuditRow("x", badType)).toEqual({ door: "other" });
    expect(classifyAuditRow("x", gateRow(String.raw`"a\qb"`))).toEqual({ door: "other" });
  });

  test("an invalid escape in a sub-step's action type is an 'other' row", () => {
    const bad = `{"onBehalfOf":{"door":"agent","captureId":"${ID}"},"action":{"type":"a\\qb","payload":{}}}`;
    expect(classifyAuditRow("x", bad)).toEqual({ door: "other" });
  });

  test("a null label is an agent row with a null label, not a missing one", () => {
    expect(classifyAuditRow("x", gateRow("null"))).toMatchObject({
      door: "agent",
      subStep: false,
      label: null,
      labelSource: "declared",
      legacyProjection: false,
    });
  });
});

describe("listByDoor - reasons and the --proposer filter", () => {
  test("a rejection carries its reason escaped; a non-string or unparseable reason is left out", () => {
    audit(
      "slack.message.post",
      `{"action":{"type":"t","payload":{}},"hitlRejectReason":"no\\u001b[31mway"}`,
      "rejected",
      T0,
    );
    audit(
      "slack.message.post",
      `{"action":{"type":"t","payload":{}},"hitlRejectReason":7}`,
      "rejected",
      T0 + 1,
    );
    audit(
      "slack.message.post",
      `{"action":{"type":"t","payload":{}},"hitlRejectReason":"cut…[truncated]`,
      "rejected",
      T0 + 2,
    );
    const rows = listByDoor(db, { door: "other" }).rows;
    // newest first
    expect(rows).toHaveLength(3);
    expect(rows[0]).not.toHaveProperty("reason");
    expect(rows[1]).not.toHaveProperty("reason");
    expect(rows[2]?.reason).toBe(escapeUnverifiedLine("no\u001b[31mway"));
    expect(rows[2]?.reason).not.toContain("\u001b");
  });

  test("an agent row keeps its reason too, and a model row is listed without capture or label", () => {
    audit(
      "slack.message.post",
      gateRow(`"a"`, "").replace(/\}$/, `,"hitlRejectReason":"declined"}`),
      "rejected",
      T0,
    );
    audit("t", `{"action":{"type":"t","origin":"model","payload":{}}}`, "approved", T0 + 1);
    const agent = listByDoor(db, { door: "agent" }).rows;
    expect(agent).toHaveLength(1);
    expect(agent[0]).toMatchObject({ captureId: ID, label: "a", reason: "declined" });
    const model = listByDoor(db, { door: "model" }).rows;
    expect(model[0]).toMatchObject({ door: "model", subStep: false });
    expect(model[0]).not.toHaveProperty("captureId");
  });

  test("--proposer drops sub-step rows, which carry no label, and keeps only the matching label", () => {
    audit("slack.message.post", gateRow(`"a"`), "approved", T0);
    audit("slack.message.post", gateRow(`"b"`), "approved", T0 + 1);
    audit(
      "jira.before.read",
      `{"onBehalfOf":{"door":"agent","captureId":"${ID}"},"action":{"type":"jira.before.read","payload":{}}}`,
      "not_required",
      T0 + 2,
    );
    expect(listByDoor(db, { door: "agent" }).rows.map((r) => r.subStep)).toEqual([
      true,
      false,
      false,
    ]);
    const only = listByDoor(db, { door: "agent", byLabel: "a" }).rows;
    expect(only.map((r) => [r.subStep, r.label])).toEqual([[false, "a"]]);
  });
});

describe("proveByProposer - lifecycle rows that are not objects", () => {
  test.each([
    ["an array", "[1,2]"],
    ["a string", '"cap"'],
    ["null", "null"],
  ])("%s is an unreadable row and makes the proof indeterminate", (_n, json) => {
    audit("capture.action.accept", json, "not_required", T0);
    const p = proveByProposer(db, { audit: { ok: true }, egress: { ok: true } });
    expect(p.completeness.unreadableRows).toBe(1);
    expect(p.completeness.causes).toContain("unreadable_row");
  });

  test("a cut row that is not an outcome row is unreadable even when its prefix looks like one", () => {
    const cut = `{"captureId":"${ID}","outcome":"executed","pad":"${"p".repeat(10)}…[truncated]`;
    audit("capture.action.accept", cut, "not_required", T0);
    audit("capture.action.outcome", cut, "not_required", T0 + 1);
    const p = proveByProposer(db, { audit: { ok: true }, egress: { ok: true } });
    // exactly one of the two (the accept) is unreadable; the outcome row is read from its prefix
    expect(p.completeness.unreadableRows).toBe(1);
  });
});
