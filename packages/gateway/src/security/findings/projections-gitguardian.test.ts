import { describe, expect, test } from "bun:test";
import type { FindingSeverity, FindingStatus } from "./normalize.ts";
import { PROJECTED_ITEM_TYPES, projectSecurityFinding } from "./projections.ts";

function project(metadata: Record<string, unknown>) {
  return projectSecurityFinding({
    service: "gitguardian",
    type: "secret_incident",
    externalId: "4242",
    metadata,
  });
}

const FULL = {
  incident_id: 4242,
  severity: "high",
  status: "TRIGGERED",
  validity: "valid",
  secret_revoked: false,
  detector: "generic_high_entropy_secret",
  source_type: "github",
  source_full_name: "acme/pay",
  source_url: "https://github.com/acme/pay",
  file_path: "src/config.ts",
};

describe("projectGitguardian", () => {
  test("is registered for gitguardian:secret_incident", () => {
    expect(PROJECTED_ITEM_TYPES).toContainEqual({
      service: "gitguardian",
      type: "secret_incident",
    });
  });

  test("projects a full incident", () => {
    expect(project(FULL)).toEqual({
      source: "gitguardian",
      kind: "secret",
      severity: "high",
      rawSeverity: "high",
      status: "open",
      rawStatus: "TRIGGERED",
      packageKey: null,
      packageVersion: null,
      fixedVersion: null,
      repoUrn: "github:acme/pay",
      projectRef: "gitguardian:acme/pay",
      filePath: "src/config.ts",
      line: null,
      rule: "generic_high_entropy_secret",
      confidence: null,
      exploitSignal: "valid secret",
      advisoryIds: [],
      dedupeKey: "gitguardian:4242",
    });
  });

  const SEVERITY_CASES: readonly (readonly [string, FindingSeverity])[] = [
    ["critical", "critical"],
    ["high", "high"],
    ["medium", "medium"],
    ["low", "low"],
    ["info", "info"],
    ["unknown", "info"],
  ];
  test.each(SEVERITY_CASES)("severity %s -> %s", (raw, expected) => {
    const p = project({ ...FULL, severity: raw });
    expect(p?.severity).toBe(expected);
    expect(p?.rawSeverity).toBe(raw);
  });

  test("a missing severity is info with no raw value", () => {
    const p = project({ ...FULL, severity: undefined });
    expect(p?.severity).toBe("info");
    expect(p?.rawSeverity).toBeNull();
  });

  const STATUS_CASES: readonly (readonly [string, FindingStatus])[] = [
    ["TRIGGERED", "open"],
    ["ASSIGNED", "open"],
    ["RESOLVED", "resolved"],
    ["IGNORED", "suppressed"],
  ];
  test.each(STATUS_CASES)("status %s -> %s", (raw, expected) => {
    const p = project({ ...FULL, status: raw });
    expect(p?.status).toBe(expected);
    expect(p?.rawStatus).toBe(raw);
  });

  test("repoUrn comes from a GitHub or GitLab source_url and is null otherwise", () => {
    expect(project({ ...FULL, source_url: "https://github.com/Acme/Pay.git" })?.repoUrn).toBe(
      "github:acme/pay",
    );
    expect(project({ ...FULL, source_url: "https://gitlab.com/grp/sub/proj" })?.repoUrn).toBe(
      "gitlab:grp/sub/proj",
    );
    expect(project({ ...FULL, source_url: null })?.repoUrn).toBeNull();
    expect(project({ ...FULL, source_url: undefined })?.repoUrn).toBeNull();
    expect(project({ ...FULL, source_url: "https://example.com/a/b" })?.repoUrn).toBeNull();
  });

  test("projectRef is null without a full name", () => {
    expect(project({ ...FULL, source_full_name: null })?.projectRef).toBeNull();
  });

  test("exploitSignal: valid, invalid, and valid but revoked", () => {
    expect(project({ ...FULL, validity: "valid", secret_revoked: null })?.exploitSignal).toBe(
      "valid secret",
    );
    expect(project({ ...FULL, validity: "invalid" })?.exploitSignal).toBeNull();
    expect(project({ ...FULL, validity: "valid", secret_revoked: true })?.exploitSignal).toBeNull();
    expect(project({ ...FULL, validity: undefined })?.exploitSignal).toBeNull();
  });

  test("dedupeKey needs a positive integer incident id, never gitguardian:null", () => {
    expect(project({ ...FULL, incident_id: 7 })?.dedupeKey).toBe("gitguardian:7");
    for (const id of [undefined, null, 0, -3, 1.5, "7", 2 ** 60]) {
      expect(project({ ...FULL, incident_id: id })?.dedupeKey).toBeNull();
    }
  });

  test("never throws on metadata where every key has the wrong type", () => {
    const wrong = Object.fromEntries(Object.keys(FULL).map((k) => [k, { x: [1] }]));
    const p = project(wrong);
    expect(p).not.toBeNull();
    expect(p?.dedupeKey).toBeNull();
    expect(p?.severity).toBe("info");
    expect(p?.status).toBe("open");
    expect(p?.repoUrn).toBeNull();
    expect(p?.projectRef).toBeNull();
    expect(p?.filePath).toBeNull();
    expect(p?.rule).toBeNull();
    expect(p?.exploitSignal).toBeNull();
  });

  test("an empty metadata object projects without throwing", () => {
    expect(project({})?.dedupeKey).toBeNull();
  });
});
