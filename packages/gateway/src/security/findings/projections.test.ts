import { describe, expect, test } from "bun:test";
import { PROJECTED_ITEM_TYPES, projectSecurityFinding } from "./projections.ts";

const item = (service: string, type: string, metadata: Record<string, unknown>) => ({
  service,
  type,
  externalId: "x",
  metadata,
});

describe("projectSecurityFinding", () => {
  test("snyk vulnerability", () => {
    const p = projectSecurityFinding(
      item("snyk", "vulnerability", {
        severity: "High",
        advisory_ids: ["cve-2024-2", "CVE-2024-1", "cve-2024-2"],
        ecosystem: "pip",
        affected_package: "Django_Rest",
        affected_versions: ["3.1.0", "3.2.0"],
        fix_version: "3.3.0",
        project_id: "p1",
        remote_repo_url: "https://github.com/Acme/Web.git",
        exploit_maturity: "Mature",
        ignored: false,
        type: "vuln",
      }),
    );
    expect(p).toEqual({
      source: "snyk",
      kind: "vuln",
      severity: "high",
      rawSeverity: "High",
      status: "open",
      rawStatus: null,
      packageKey: "pypi:django-rest",
      packageVersion: "3.1.0",
      fixedVersion: "3.3.0",
      repoUrn: "github:acme/web",
      projectRef: "snyk:p1",
      filePath: null,
      line: null,
      rule: null,
      confidence: null,
      exploitSignal: "Mature",
      advisoryIds: ["CVE-2024-1", "CVE-2024-2"],
      dedupeKey: null,
    });
  });

  test("snyk license kind and ignored status", () => {
    const p = projectSecurityFinding(
      item("snyk", "vulnerability", { type: "license", ignored: true }),
    );
    expect(p?.kind).toBe("license");
    expect(p?.status).toBe("suppressed");
  });

  test("semgrep finding", () => {
    const p = projectSecurityFinding(
      item("semgrep", "finding", {
        severity: "high",
        confidence: "HIGH",
        rule_name: "r.sqli",
        file_path: "src/a.ts",
        line: 12,
        repository: "acme/web",
        repository_url: "https://github.com/acme/web",
        triage_state: "ignored",
        status: "open",
      }),
    );
    expect(p).toEqual({
      source: "semgrep",
      kind: "code",
      severity: "high",
      rawSeverity: "high",
      status: "suppressed",
      rawStatus: "open",
      packageKey: null,
      packageVersion: null,
      fixedVersion: null,
      repoUrn: "github:acme/web",
      projectRef: "semgrep:acme/web",
      filePath: "src/a.ts",
      line: 12,
      rule: "r.sqli",
      confidence: "high",
      exploitSignal: null,
      advisoryIds: [],
      dedupeKey: "github:acme/web|src/a.ts|r.sqli|12",
    });
  });

  test("sonarqube vulnerability", () => {
    const p = projectSecurityFinding(
      item("sonarqube", "code_issue", {
        type: "VULNERABILITY",
        severity: "BLOCKER",
        status: "RESOLVED",
        resolution: "WONTFIX",
        rule: "java:S1",
        project_key: "k1",
        file_path: "A.java",
        line: 3,
        scm_url: "git@github.com:acme/svc.git",
      }),
    );
    expect(p).toEqual({
      source: "sonarqube",
      kind: "code",
      severity: "critical",
      rawSeverity: "BLOCKER",
      status: "suppressed",
      rawStatus: "RESOLVED",
      packageKey: null,
      packageVersion: null,
      fixedVersion: null,
      repoUrn: "github:acme/svc",
      projectRef: "sonarqube:k1",
      filePath: "A.java",
      line: 3,
      rule: "java:S1",
      confidence: null,
      exploitSignal: null,
      advisoryIds: [],
      dedupeKey: "github:acme/svc|A.java|java:S1|3",
    });
  });

  test("sonarqube BUG and CODE_SMELL project to null", () => {
    expect(projectSecurityFinding(item("sonarqube", "code_issue", { type: "BUG" }))).toBeNull();
    expect(
      projectSecurityFinding(item("sonarqube", "code_issue", { type: "CODE_SMELL" })),
    ).toBeNull();
  });

  test("wiz issue", () => {
    const p = projectSecurityFinding(
      item("wiz", "issue", {
        severity: "CRITICAL",
        status: "RESOLVED",
        source_rule_id: "rule-1",
        entity_id: "e1",
        project_ids: ["pr1", "pr2"],
        repo_url: "https://gitlab.com/g/s/r",
      }),
    );
    expect(p).toEqual({
      source: "wiz",
      kind: "misconfig",
      severity: "critical",
      rawSeverity: "CRITICAL",
      status: "resolved",
      rawStatus: "RESOLVED",
      packageKey: null,
      packageVersion: null,
      fixedVersion: null,
      repoUrn: "gitlab:g/s/r",
      projectRef: "wiz:pr1",
      filePath: null,
      line: null,
      rule: "rule-1",
      confidence: null,
      exploitSignal: null,
      advisoryIds: [],
      dedupeKey: "wiz|e1|rule-1",
    });
  });

  test("snyk with no advisory_ids falls back to cve_id", () => {
    const p = projectSecurityFinding(item("snyk", "vulnerability", { cve_id: "cve-2024-1" }));
    expect(p?.advisoryIds).toEqual(["CVE-2024-1"]);
  });

  test('snyk exploit_maturity "No Known Exploit" gives exploitSignal null', () => {
    const p = projectSecurityFinding(
      item("snyk", "vulnerability", { exploit_maturity: "No Known Exploit" }),
    );
    expect(p?.exploitSignal).toBeNull();
  });

  test("snyk exploit_maturity absence values (API and UI spellings) give null; real signals stay", () => {
    for (const v of [
      "no-known-exploit",
      "No known exploit",
      "no-data",
      "No data",
      "Not Defined",
      "",
      "  ",
    ]) {
      const p = projectSecurityFinding(item("snyk", "vulnerability", { exploit_maturity: v }));
      expect(p?.exploitSignal).toBeNull();
    }
    for (const v of ["mature", "proof-of-concept", "Proof of concept"]) {
      const p = projectSecurityFinding(item("snyk", "vulnerability", { exploit_maturity: v }));
      expect(p?.exploitSignal).toBe(v);
    }
  });

  test("projections never throw on malformed metadata", () => {
    const meta = { severity: 5, advisory_ids: "x", line: "ten", affected_versions: {} };
    const projected: string[] = [];
    for (const t of PROJECTED_ITEM_TYPES) {
      const p = projectSecurityFinding(item(t.service, t.type, meta));
      if (p === null) continue;
      projected.push(t.service);
      expect(p.severity).toBe("info");
      expect(p.line).toBeNull();
    }
    // Most of them still make a finding of it, so the two checks above did run.
    expect(projected).toContain("snyk");
  });

  test("an unprojected type returns null", () => {
    expect(projectSecurityFinding(item("github", "pr", {}))).toBeNull();
    expect(projectSecurityFinding(item("snyk", "constructor", {}))).toBeNull();
  });

  test("dedupeKey is null without a repo or file, and wiz keys on entity", () => {
    const s = projectSecurityFinding(
      item("semgrep", "finding", { file_path: "a", rule_name: "r", line: 1 }),
    );
    expect(s?.dedupeKey).toBeNull();
    const wiz = (e: string) =>
      projectSecurityFinding(item("wiz", "issue", { source_rule_id: "r", entity_id: e }))
        ?.dedupeKey;
    expect(wiz("a")).not.toBe(wiz("b"));
    expect(
      projectSecurityFinding(item("wiz", "issue", { source_rule_id: "r" }))?.dedupeKey,
    ).toBeNull();
  });

  test("projectRef is null when the project field is empty", () => {
    expect(
      projectSecurityFinding(item("snyk", "vulnerability", { project_id: "" }))?.projectRef,
    ).toBeNull();
    expect(
      projectSecurityFinding(item("semgrep", "finding", { repository: null }))?.projectRef,
    ).toBeNull();
    expect(
      projectSecurityFinding(item("wiz", "issue", { project_ids: [] }))?.projectRef,
    ).toBeNull();
  });

  test("sonarqube without scm_url has a null dedupeKey", () => {
    const p = projectSecurityFinding(
      item("sonarqube", "code_issue", {
        type: "VULNERABILITY",
        rule: "r",
        file_path: "a",
        line: 1,
      }),
    );
    expect(p?.dedupeKey).toBeNull();
  });

  test("sonarqube and wiz status mapping", () => {
    const sonar = (m: Record<string, unknown>) =>
      projectSecurityFinding(item("sonarqube", "code_issue", { type: "VULNERABILITY", ...m }))
        ?.status;
    expect(sonar({ status: "FALSE_POSITIVE" })).toBe("suppressed");
    expect(sonar({ status: "RESOLVED" })).toBe("resolved");
    expect(projectSecurityFinding(item("wiz", "issue", { status: "REJECTED" }))?.status).toBe(
      "suppressed",
    );
  });

  test("non-URL repo fields give a null repoUrn", () => {
    expect(
      projectSecurityFinding(item("semgrep", "finding", { repository_url: "not a url" }))?.repoUrn,
    ).toBeNull();
    expect(
      projectSecurityFinding(item("snyk", "vulnerability", { remote_repo_url: "nope" }))?.repoUrn,
    ).toBeNull();
  });

  test("semgrep line must be an integer", () => {
    const line = (v: unknown) =>
      projectSecurityFinding(item("semgrep", "finding", { line: v }))?.line;
    expect(line(1.5)).toBeNull();
    expect(line("12")).toBeNull();
  });

  test("pre-1.5 snyk row without ecosystem keys the package as unknown", () => {
    const p = projectSecurityFinding(item("snyk", "vulnerability", { affected_package: "Lodash" }));
    expect(p?.packageKey).toBe("unknown:lodash");
  });

  test("wrong types inside arrays do not throw", () => {
    const meta = {
      project_ids: [1],
      advisory_ids: [5],
      affected_versions: [null],
      severity: "high",
    };
    let projected = 0;
    for (const t of PROJECTED_ITEM_TYPES) {
      const p = projectSecurityFinding(item(t.service, t.type, meta));
      if (p === null) continue;
      projected += 1;
      expect(p.advisoryIds).toEqual([]);
      expect(p.packageVersion).toBeNull();
      expect(p.projectRef).toBeNull();
    }
    // snyk, semgrep, wiz, gitguardian, the sonarqube hotspot, GitHub's three and Security Hub project; a sonarqube issue
    // needs type VULNERABILITY and trivy a kind.
    expect(projected).toBe(9);
  });
});
