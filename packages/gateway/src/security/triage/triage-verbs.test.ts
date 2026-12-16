// Phase 12 slice 5 (T9): every cell of the verb table. An accepted cell builds the exact tool input;
// a refused one says why and builds nothing.
import { describe, expect, test } from "bun:test";

import {
  isSonarCloudBase,
  needsSonarBase,
  SONAR_CLOUD_ACKNOWLEDGED_REFUSAL,
  type TriageFlags,
  type TriageVerb,
  triageVerbInput,
} from "./triage-verbs.ts";

const SEMGREP = "semgrep:finding";
const ISSUE = "sonarqube:code_issue";
const HOTSPOT = "sonarqube:security_hotspot";
const GG = "gitguardian:secret_incident";

const SEMGREP_BASE = { findingId: 42, issue_type: "sast" };
const ISSUE_BASE = { issueKey: "AX-1" };
const HOTSPOT_BASE = { hotspotKey: "HS-1" };
const GG_BASE = { id: 7 };
const SERVER = { sonarCloud: false };

function input(
  key: string,
  base: Record<string, unknown>,
  verb: TriageVerb,
  flags: TriageFlags = {},
) {
  return triageVerbInput(key, base, verb, flags, SERVER);
}

describe("Semgrep", () => {
  test("each verb sets its triage state", () => {
    expect(input(SEMGREP, SEMGREP_BASE, "suppress")).toEqual({
      ok: true,
      input: { findingId: 42, issue_type: "sast", state: "ignored" },
    });
    expect(input(SEMGREP, SEMGREP_BASE, "suppress", { reason: "false_positive" })).toEqual({
      ok: true,
      input: { findingId: 42, issue_type: "sast", state: "ignored", reason: "false_positive" },
    });
    expect(input(SEMGREP, SEMGREP_BASE, "review")).toEqual({
      ok: true,
      input: { findingId: 42, issue_type: "sast", state: "reviewing" },
    });
    expect(input(SEMGREP, SEMGREP_BASE, "resolve")).toEqual({
      ok: true,
      input: { findingId: 42, issue_type: "sast", state: "fixing" },
    });
    expect(input(SEMGREP, SEMGREP_BASE, "reopen", { note: "back" })).toEqual({
      ok: true,
      input: { findingId: 42, issue_type: "sast", state: "reopened", note: "back" },
    });
  });

  test("refuses a reason outside the five, a reason on another verb, --resolution and --revoked", () => {
    expect(input(SEMGREP, SEMGREP_BASE, "suppress", { reason: "wontfix" })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("acceptable_risk"),
    });
    for (const verb of ["review", "resolve", "reopen"] as const) {
      expect(input(SEMGREP, SEMGREP_BASE, verb, { reason: "no_time" })).toEqual({
        ok: false,
        reason: "--reason applies only to suppress on a Semgrep finding",
      });
    }
    expect(input(SEMGREP, SEMGREP_BASE, "review", { resolution: "safe" }).ok).toBe(false);
    expect(input(SEMGREP, SEMGREP_BASE, "resolve", { revoked: true }).ok).toBe(false);
  });
});

describe("SonarQube issue", () => {
  test("suppress needs a reason; reopen takes none", () => {
    expect(input(ISSUE, ISSUE_BASE, "suppress", { reason: "false_positive" })).toEqual({
      ok: true,
      input: { issueKey: "AX-1", transition: "falsepositive" },
    });
    expect(input(ISSUE, ISSUE_BASE, "suppress", { reason: "accepted", note: "risk ok" })).toEqual({
      ok: true,
      input: { issueKey: "AX-1", transition: "accept", comment: "risk ok" },
    });
    expect(input(ISSUE, ISSUE_BASE, "suppress")).toEqual({
      ok: false,
      reason: "suppressing a SonarQube issue needs --reason false_positive or --reason accepted",
    });
    expect(input(ISSUE, ISSUE_BASE, "suppress", { reason: "no_time" }).ok).toBe(false);
    expect(input(ISSUE, ISSUE_BASE, "reopen")).toEqual({
      ok: true,
      input: { issueKey: "AX-1", transition: "reopen" },
    });
    expect(input(ISSUE, ISSUE_BASE, "reopen", { reason: "accepted" }).ok).toBe(false);
  });

  test("review and resolve are refused", () => {
    for (const verb of ["review", "resolve"] as const) {
      const out = input(ISSUE, ISSUE_BASE, verb);
      expect(out.ok).toBe(false);
      expect(out.ok ? "" : out.reason).toContain(`no ${verb} transition`);
    }
  });

  test("refuses --resolution and --revoked", () => {
    expect(input(ISSUE, ISSUE_BASE, "reopen", { resolution: "fixed" }).ok).toBe(false);
    expect(input(ISSUE, ISSUE_BASE, "reopen", { revoked: false }).ok).toBe(false);
  });
});

describe("SonarQube hotspot", () => {
  test("each verb sets its status and resolution", () => {
    expect(input(HOTSPOT, HOTSPOT_BASE, "suppress")).toEqual({
      ok: true,
      input: { hotspotKey: "HS-1", status: "REVIEWED", resolution: "SAFE" },
    });
    expect(input(HOTSPOT, HOTSPOT_BASE, "review", { resolution: "fixed" })).toEqual({
      ok: true,
      input: { hotspotKey: "HS-1", status: "REVIEWED", resolution: "FIXED" },
    });
    expect(input(HOTSPOT, HOTSPOT_BASE, "review", { resolution: "acknowledged" })).toEqual({
      ok: true,
      input: { hotspotKey: "HS-1", status: "REVIEWED", resolution: "ACKNOWLEDGED" },
    });
    expect(input(HOTSPOT, HOTSPOT_BASE, "resolve")).toEqual({
      ok: true,
      input: { hotspotKey: "HS-1", status: "REVIEWED", resolution: "FIXED" },
    });
    expect(input(HOTSPOT, HOTSPOT_BASE, "reopen", { note: "look again" })).toEqual({
      ok: true,
      input: { hotspotKey: "HS-1", status: "TO_REVIEW", comment: "look again" },
    });
  });

  test("review needs --resolution; the other verbs refuse it; --reason and --revoked never apply", () => {
    expect(input(HOTSPOT, HOTSPOT_BASE, "review").ok).toBe(false);
    for (const verb of ["suppress", "resolve", "reopen"] as const) {
      expect(input(HOTSPOT, HOTSPOT_BASE, verb, { resolution: "safe" }).ok).toBe(false);
    }
    expect(input(HOTSPOT, HOTSPOT_BASE, "suppress", { reason: "false_positive" }).ok).toBe(false);
    expect(input(HOTSPOT, HOTSPOT_BASE, "resolve", { revoked: true }).ok).toBe(false);
  });

  test("ACKNOWLEDGED on a SonarQube Cloud base is refused with the connector's own message", () => {
    expect(
      triageVerbInput(
        HOTSPOT,
        HOTSPOT_BASE,
        "review",
        { resolution: "acknowledged" },
        { sonarCloud: true },
      ),
    ).toEqual({ ok: false, reason: SONAR_CLOUD_ACKNOWLEDGED_REFUSAL });
    expect(SONAR_CLOUD_ACKNOWLEDGED_REFUSAL).toBe(
      "resolution ACKNOWLEDGED is not available on SonarQube Cloud (sonarcloud.io, sonarqube.us, sonarqube.au)",
    );
    expect(needsSonarBase(HOTSPOT, "review", { resolution: "acknowledged" })).toBe(true);
    expect(needsSonarBase(HOTSPOT, "review", { resolution: "safe" })).toBe(false);
    expect(needsSonarBase(ISSUE, "review", { resolution: "acknowledged" })).toBe(false);
  });

  test("isSonarCloudBase: no base is the Cloud default; the three Cloud hosts; a Server host is not", () => {
    expect(isSonarCloudBase(undefined)).toBe(true);
    expect(isSonarCloudBase("  ")).toBe(true);
    expect(isSonarCloudBase("https://sonarcloud.io")).toBe(true);
    expect(isSonarCloudBase("https://SonarQube.US/")).toBe(true);
    expect(isSonarCloudBase("https://sonarqube.au")).toBe(true);
    expect(isSonarCloudBase("https://sonar.acme.internal")).toBe(false);
    expect(isSonarCloudBase("not a url")).toBe(false);
  });
});

describe("GitGuardian", () => {
  test("suppress needs one of the four reasons; resolve needs --revoked; reopen is TRIGGERED", () => {
    expect(input(GG, GG_BASE, "suppress", { reason: "test_credential" })).toEqual({
      ok: true,
      input: { id: 7, status: "IGNORED", ignore_reason: "test_credential" },
    });
    expect(input(GG, GG_BASE, "suppress").ok).toBe(false);
    expect(input(GG, GG_BASE, "suppress", { reason: "acceptable_risk" }).ok).toBe(false);
    expect(input(GG, GG_BASE, "resolve", { revoked: true })).toEqual({
      ok: true,
      input: { id: 7, status: "RESOLVED", secret_revoked: true },
    });
    expect(input(GG, GG_BASE, "resolve", { revoked: false, note: "rotated" })).toEqual({
      ok: true,
      input: { id: 7, status: "RESOLVED", secret_revoked: false, note: "rotated" },
    });
    expect(input(GG, GG_BASE, "resolve")).toEqual({
      ok: false,
      reason: "resolving a GitGuardian incident needs --revoked yes or --revoked no",
    });
    expect(input(GG, GG_BASE, "reopen")).toEqual({
      ok: true,
      input: { id: 7, status: "TRIGGERED" },
    });
  });

  test("review is refused; a stray flag is refused", () => {
    expect(input(GG, GG_BASE, "review").ok).toBe(false);
    expect(input(GG, GG_BASE, "reopen", { revoked: true }).ok).toBe(false);
    expect(input(GG, GG_BASE, "suppress", { reason: "invalid", revoked: true }).ok).toBe(false);
    expect(input(GG, GG_BASE, "resolve", { revoked: true, reason: "invalid" }).ok).toBe(false);
    expect(input(GG, GG_BASE, "reopen", { resolution: "safe" }).ok).toBe(false);
  });
});

describe("the note", () => {
  test("an empty or blank note is refused", () => {
    for (const note of ["", "   "]) {
      expect(input(SEMGREP, SEMGREP_BASE, "review", { note })).toEqual({
        ok: false,
        reason: "the note is empty; nothing was sent",
      });
    }
  });

  test("each tool's limit: at the limit accepted, one over refused, never cut", () => {
    const cases: [string, Record<string, unknown>, TriageVerb, TriageFlags, number, string][] = [
      [SEMGREP, SEMGREP_BASE, "review", {}, 3000, "note"],
      [ISSUE, ISSUE_BASE, "reopen", {}, 1000, "comment"],
      [HOTSPOT, HOTSPOT_BASE, "reopen", {}, 1000, "comment"],
      [GG, GG_BASE, "reopen", {}, 10_000, "note"],
    ];
    for (const [key, base, verb, flags, max, noteKey] of cases) {
      const at = input(key, base, verb, { ...flags, note: "x".repeat(max) });
      expect(at.ok ? at.input[noteKey] : undefined, key).toBe("x".repeat(max));
      const over = input(key, base, verb, { ...flags, note: "x".repeat(max + 1) });
      expect(over.ok, key).toBe(false);
      expect(over.ok ? "" : over.reason, key).toContain(`at most ${String(max)}`);
    }
  });
});

test("an unknown target has no verbs", () => {
  expect(input("snyk:vulnerability", {}, "suppress").ok).toBe(false);
  expect(input("toString", {}, "suppress").ok).toBe(false);
});
