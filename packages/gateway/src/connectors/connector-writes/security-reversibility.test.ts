// The reversibility of the four security triage rows (`security-reversibility.ts`): every inverse of
// the T3 ruling, built by the REAL reader's capture from a recorded reply, the `none` sentinel cases,
// and the SonarQube issue guard that refuses a prior state no triage could be undone from.
import { describe, expect, test } from "bun:test";

import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import {
  checkReversibilityTable,
  REVERSIBILITY_TABLE,
  reversibilityClassOf,
} from "./reversibility.ts";
import { CAPTURE_NONE } from "./security.ts";
import { SECURITY_REVERSIBILITY } from "./security-reversibility.ts";
import type { ConnectorWriteRow } from "./types.ts";

function rowOf(id: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === id);
  if (r === undefined) throw new Error(`no row ${id}`);
  return r;
}

const mcp = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

/** The REAL reader on a recorded reply: the display select, then the capture (exactly its keys). */
function capture(id: string, reply: unknown): Record<string, string> {
  const reader = rowOf(id).before;
  if (reader?.captures === undefined) throw new Error(`${id} captures nothing`);
  expect(() => reader.select(mcp(reply), {}, undefined)).not.toThrow();
  const got = reader.captures.pick(mcp(reply), {}, undefined);
  expect(Object.keys(got).sort()).toEqual([...reader.captures.keys].sort());
  for (const v of Object.values(got)) {
    expect(v.length > 0 && v.length <= 512).toBe(true);
  }
  return { ...got };
}

function invert(id: string, input: Record<string, unknown>, captured: Record<string, string>) {
  const d = rowOf(id).reversibility;
  if (d?.class !== "reversible") throw new Error(`${id} is not reversible`);
  expect(d.inverse).toBe(id);
  return d.invert(input, captured);
}

const IDS = [
  "semgrep_finding_triage",
  "sonarqube_issue_transition",
  "sonarqube_hotspot_review",
  "gitguardian_incident_set_status",
];

describe("the four triage rows are reversible through their own tool", () => {
  test("each is in the one table, applied, with its captures on the reader", () => {
    for (const id of IDS) {
      expect(Object.hasOwn(REVERSIBILITY_TABLE, id), id).toBe(true);
      expect(REVERSIBILITY_TABLE[id]).toBe(SECURITY_REVERSIBILITY[id]);
      expect(reversibilityClassOf(rowOf(id)), id).toBe("reversible");
      expect(rowOf(id).before?.captures, id).toBe(SECURITY_REVERSIBILITY[id]?.captures);
    }
    expect(checkReversibilityTable(CONNECTOR_WRITE_ROWS)).toEqual([]);
  });
});

describe("Semgrep: the prior triage state, or reopened", () => {
  const ID = "semgrep_finding_triage";
  const call = { findingId: 42, state: "reviewing" };

  test("prior ignored: ignored with the prior reason", () => {
    const c = capture(ID, { id: 42, triage_state: "ignored", triage_reason: "false_positive" });
    expect(invert(ID, call, c)).toEqual({
      findingId: 42,
      state: "ignored",
      reason: "false_positive",
    });
  });

  test("prior ignored with a reason outside the tool's enum: no inverse the tool would reject", () => {
    const c = capture(ID, { id: 42, triage_state: "ignored", triage_reason: "vendor_new_reason" });
    expect(c["triage_reason"]).toBe("vendor_new_reason");
    expect(invert(ID, call, c)).toBeUndefined();
    // Every reason the 0.25.0 tool accepts still inverts.
    for (const reason of [
      "acceptable_risk",
      "false_positive",
      "no_time",
      "no_triage_reason",
      "duplicate",
    ]) {
      const ok = capture(ID, { id: 42, triage_state: "ignored", triage_reason: reason });
      expect(invert(ID, call, ok), reason).toEqual({ findingId: 42, state: "ignored", reason });
    }
  });

  test("prior ignored with no reason (`none`): ignored, no reason", () => {
    const c = capture(ID, { id: 42, triage_state: "ignored", triage_reason: null });
    expect(c["triage_reason"]).toBe(CAPTURE_NONE);
    expect(invert(ID, call, c)).toEqual({ findingId: 42, state: "ignored" });
  });

  test.each(["reviewing", "fixing"])("prior %s: the same state", (prior) => {
    const c = capture(ID, { triage_state: prior });
    expect(invert(ID, { findingId: "42", issue_type: "sca", state: "ignored" }, c)).toEqual({
      findingId: 42,
      issue_type: "sca",
      state: prior,
    });
  });

  test.each(["untriaged", "reopened", "provisionally_ignored"])("prior %s: reopened", (prior) => {
    const c = capture(ID, { triage_state: prior });
    expect(invert(ID, { findingId: 42, state: "ignored", reason: "no_time" }, c)).toEqual({
      findingId: 42,
      state: "reopened",
    });
  });

  test("no inverse: an unknown or absent state, a call that changed nothing, a bad finding id", () => {
    expect(invert(ID, call, capture(ID, { triage_state: "muted" }))).toBeUndefined();
    expect(invert(ID, call, capture(ID, {}))).toBeUndefined();
    expect(invert(ID, call, capture(ID, { triage_state: "reviewing" }))).toBeUndefined();
    expect(
      invert(ID, { findingId: 42, state: "reopened" }, capture(ID, { triage_state: "untriaged" })),
    ).toBeUndefined();
    expect(invert(ID, { ...call, findingId: 0 }, capture(ID, { triage_state: "fixing" }))).toBe(
      undefined,
    );
  });
});

describe("SonarQube issue: from issueStatus, else from status and resolution", () => {
  const ID = "sonarqube_issue_transition";
  const accept = { issueKey: "AX-1", transition: "accept" };
  const fp = { issueKey: "AX-1", transition: "falsepositive" };

  test.each([
    [{ issueStatus: "OPEN", status: "OPEN" }, accept, "reopen"],
    [{ issueStatus: "CONFIRMED", status: "CONFIRMED" }, fp, "reopen"],
    [{ issueStatus: "ACCEPTED", status: "RESOLVED", resolution: "WONTFIX" }, fp, "accept"],
    [{ issueStatus: "FALSE_POSITIVE", status: "RESOLVED" }, accept, "falsepositive"],
    // A SonarQube Server before 10.4: no issueStatus.
    [{ status: "OPEN" }, accept, "reopen"],
    [{ status: "CONFIRMED" }, accept, "reopen"],
    [{ status: "REOPENED" }, fp, "reopen"],
    [{ status: "RESOLVED", resolution: "WONTFIX" }, fp, "accept"],
    [{ status: "RESOLVED", resolution: "FALSE-POSITIVE" }, accept, "falsepositive"],
  ] as const)("prior %o, call %o: %s", (reply, input, transition) => {
    const c = capture(ID, { key: "AX-1", ...reply });
    expect(invert(ID, input, c)).toEqual({ issueKey: "AX-1", transition });
  });

  test("a missing issueStatus is captured as `none`", () => {
    expect(capture(ID, { status: "OPEN" })).toEqual({
      issueStatus: CAPTURE_NONE,
      status: "OPEN",
      resolution: CAPTURE_NONE,
    });
  });

  test("no inverse for a call that changed nothing", () => {
    expect(invert(ID, accept, capture(ID, { issueStatus: "ACCEPTED" }))).toBeUndefined();
  });

  const guard = rowOf(ID).before?.guard;

  test.each([
    { issueStatus: "FIXED", status: "CLOSED", resolution: "FIXED" },
    { issueStatus: "DEFERRED" },
    { issueStatus: "CLOSED", status: "CLOSED" },
    { status: "CLOSED", resolution: "FIXED" },
    { status: "RESOLVED", resolution: "FIXED" },
    { status: "RESOLVED", resolution: "REMOVED" },
    { status: "RESOLVED" },
    { status: "SOMETHING_NEW" },
    {},
  ])("the guard refuses a prior state with no inverse: %o", (reply) => {
    expect(guard?.appliesTo({ issueKey: "AX-1", transition: "reopen" }, undefined)).toBe(true);
    expect(guard?.allows(mcp(reply), {}, undefined, undefined)).toBe(false);
    expect(invert(ID, accept, capture(ID, reply))).toBeUndefined();
  });

  test("the guard allows exactly the invertible prior states, and its reason names why", () => {
    for (const reply of [
      { issueStatus: "OPEN" },
      { issueStatus: "CONFIRMED" },
      { issueStatus: "ACCEPTED" },
      { issueStatus: "FALSE_POSITIVE" },
      { status: "REOPENED" },
      { status: "RESOLVED", resolution: "WONTFIX" },
      { status: "RESOLVED", resolution: "FALSE-POSITIVE" },
    ]) {
      expect(guard?.allows(mcp(reply), {}, undefined, undefined), JSON.stringify(reply)).toBe(true);
    }
    expect(guard?.reason).toContain("already fixed or closed, or its state could not be read");
    // A reply that is not an object refuses (fail closed: the runner treats a throw as a refusal).
    expect(() => guard?.allows("not json", {}, undefined, undefined)).toThrow();
  });
});

describe("SonarQube hotspot: exact", () => {
  const ID = "sonarqube_hotspot_review";

  test("prior TO_REVIEW: TO_REVIEW", () => {
    const c = capture(ID, { key: "AY-1", status: "TO_REVIEW", resolution: null });
    expect(c["resolution"]).toBe(CAPTURE_NONE);
    expect(invert(ID, { hotspotKey: "AY-1", status: "REVIEWED", resolution: "SAFE" }, c)).toEqual({
      hotspotKey: "AY-1",
      status: "TO_REVIEW",
    });
  });

  test.each(["FIXED", "SAFE", "ACKNOWLEDGED"])(
    "prior REVIEWED + %s: REVIEWED + the same",
    (res) => {
      const c = capture(ID, { status: "REVIEWED", resolution: res });
      expect(invert(ID, { hotspotKey: "AY-1", status: "TO_REVIEW" }, c)).toEqual({
        hotspotKey: "AY-1",
        status: "REVIEWED",
        resolution: res,
      });
    },
  );

  test("no inverse: REVIEWED with no resolution, an unknown status, a call that changed nothing", () => {
    const to = { hotspotKey: "AY-1", status: "TO_REVIEW" };
    expect(invert(ID, to, capture(ID, { status: "REVIEWED" }))).toBeUndefined();
    expect(invert(ID, to, capture(ID, { status: "CLOSED" }))).toBeUndefined();
    expect(invert(ID, to, capture(ID, { status: "TO_REVIEW" }))).toBeUndefined();
    expect(
      invert(
        ID,
        { hotspotKey: "AY-1", status: "REVIEWED", resolution: "SAFE" },
        capture(ID, { status: "REVIEWED", resolution: "SAFE" }),
      ),
    ).toBeUndefined();
  });
});

describe("GitGuardian: the prior status with its field; reopen as TRIGGERED", () => {
  const ID = "gitguardian_incident_set_status";
  const ignore = { id: 7, status: "IGNORED", ignore_reason: "low_risk" };
  const resolve = { id: 7, status: "RESOLVED", secret_revoked: true };

  test.each([
    [true, "true"],
    [false, "false"],
  ] as const)("prior RESOLVED, secret_revoked %s: RESOLVED with the boolean", (revoked, text) => {
    const c = capture(ID, { id: 7, status: "RESOLVED", secret_revoked: revoked });
    expect(c["secret_revoked"]).toBe(text);
    expect(invert(ID, ignore, c)).toEqual({ id: 7, status: "RESOLVED", secret_revoked: revoked });
  });

  test("prior IGNORED: IGNORED with the prior reason", () => {
    const c = capture(ID, { status: "IGNORED", ignore_reason: "test_credential" });
    expect(invert(ID, resolve, c)).toEqual({
      id: 7,
      status: "IGNORED",
      ignore_reason: "test_credential",
    });
  });

  test("prior IGNORED with a reason outside the tool's enum: no inverse the tool would reject", () => {
    const c = capture(ID, { status: "IGNORED", ignore_reason: "vendor_new_reason" });
    expect(c["ignore_reason"]).toBe("vendor_new_reason");
    expect(invert(ID, resolve, c)).toBeUndefined();
    for (const reason of ["test_credential", "false_positive", "low_risk", "invalid"]) {
      const ok = capture(ID, { status: "IGNORED", ignore_reason: reason });
      expect(invert(ID, resolve, ok), reason).toEqual({
        id: 7,
        status: "IGNORED",
        ignore_reason: reason,
      });
    }
  });

  test.each(["TRIGGERED", "ASSIGNED"])("prior %s: TRIGGERED", (prior) => {
    const c = capture(ID, { status: prior, secret_revoked: null, ignore_reason: null });
    expect(invert(ID, resolve, c)).toEqual({ id: 7, status: "TRIGGERED" });
  });

  test("the sentinels: no inverse rather than a guess", () => {
    const noRevoked = capture(ID, { status: "RESOLVED", secret_revoked: null });
    expect(noRevoked["secret_revoked"]).toBe(CAPTURE_NONE);
    expect(invert(ID, ignore, noRevoked)).toBeUndefined();
    const noReason = capture(ID, { status: "IGNORED" });
    expect(noReason["ignore_reason"]).toBe(CAPTURE_NONE);
    expect(invert(ID, resolve, noReason)).toBeUndefined();
    expect(invert(ID, resolve, capture(ID, {}))).toBeUndefined();
  });

  test("no inverse for a call that changed nothing, or a bad id", () => {
    expect(
      invert(ID, { id: 7, status: "ASSIGNED" }, capture(ID, { status: "TRIGGERED" })),
    ).toBeUndefined();
    expect(
      invert(ID, resolve, capture(ID, { status: "RESOLVED", secret_revoked: true })),
    ).toBeUndefined();
    expect(
      invert(
        ID,
        { ...resolve, id: "7" },
        capture(ID, { status: "IGNORED", ignore_reason: "invalid" }),
      ),
    ).toBe(undefined);
  });
});
