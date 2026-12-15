import { describe, expect, test } from "bun:test";
import type { FindingSeverity, FindingStatus } from "./normalize.ts";
import { PROJECTED_ITEM_TYPES, projectSecurityFinding } from "./projections.ts";

function project(metadata: Record<string, unknown>) {
  return projectSecurityFinding({
    service: "sonarqube",
    type: "security_hotspot",
    externalId: "AYx-hot-1",
    metadata,
  });
}

const FULL = {
  key: "AYx-hot-1",
  project_key: "acme_web",
  component: "acme_web:src/db/query.ts",
  file_path: "src/db/query.ts",
  line: 42,
  rule: "typescript:S2077",
  security_category: "sql-injection",
  vulnerability_probability: "HIGH",
  status: "TO_REVIEW",
  resolution: null,
  scm_url: "https://github.com/acme/web",
};

describe("projectSonarHotspot", () => {
  test("is registered for sonarqube:security_hotspot", () => {
    expect(PROJECTED_ITEM_TYPES).toContainEqual({ service: "sonarqube", type: "security_hotspot" });
  });

  test("projects a full hotspot as a code finding", () => {
    expect(project(FULL)).toEqual({
      source: "sonarqube",
      kind: "code",
      severity: "high",
      rawSeverity: "HIGH",
      status: "open",
      rawStatus: "TO_REVIEW",
      packageKey: null,
      packageVersion: null,
      fixedVersion: null,
      repoUrn: "github:acme/web",
      projectRef: "sonarqube:acme_web",
      filePath: "src/db/query.ts",
      line: 42,
      rule: "typescript:S2077",
      confidence: null,
      exploitSignal: null,
      advisoryIds: [],
      dedupeKey: "github:acme/web|src/db/query.ts|typescript:S2077|42",
    });
  });

  test("severity from vulnerability_probability", () => {
    const cases: readonly [unknown, FindingSeverity][] = [
      ["HIGH", "high"],
      ["MEDIUM", "medium"],
      ["LOW", "low"],
      ["high", "high"],
      ["BLOCKER", "info"],
      [null, "info"],
      [3, "info"],
    ];
    for (const [probability, severity] of cases) {
      expect(project({ ...FULL, vulnerability_probability: probability })?.severity).toBe(severity);
    }
  });

  test("status table", () => {
    const cases: readonly [unknown, unknown, FindingStatus][] = [
      ["TO_REVIEW", null, "open"],
      ["REVIEWED", "FIXED", "resolved"],
      ["REVIEWED", "SAFE", "suppressed"],
      // SonarQube's meaning: reviewed, and the risk is real; it still needs a fix.
      ["REVIEWED", "ACKNOWLEDGED", "open"],
      ["REVIEWED", null, "open"],
      [null, null, "open"],
    ];
    for (const [status, resolution, expected] of cases) {
      expect(project({ ...FULL, status, resolution })?.status).toBe(expected);
    }
  });

  test("a null project_key means no project ref", () => {
    expect(project({ ...FULL, project_key: null })?.projectRef).toBeNull();
  });

  test("no scm link means no repo and no dedupe key", () => {
    const p = project({ ...FULL, scm_url: null });
    expect(p?.repoUrn).toBeNull();
    expect(p?.dedupeKey).toBeNull();
  });

  test("never throws on wrong-typed metadata", () => {
    const wrong = {
      key: 1,
      project_key: [],
      component: {},
      file_path: 7,
      line: "42",
      rule: false,
      security_category: null,
      vulnerability_probability: { x: 1 },
      status: 9,
      resolution: [],
      scm_url: 12,
    };
    const p = project(wrong);
    expect(p).not.toBeNull();
    expect(p?.severity).toBe("info");
    expect(p?.status).toBe("open");
    expect(p?.line).toBeNull();
    expect(p?.projectRef).toBeNull();
    expect(() => project({})).not.toThrow();
  });
});
