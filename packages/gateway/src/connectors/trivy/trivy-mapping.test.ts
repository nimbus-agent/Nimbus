import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mapTrivyReport, type TrivyFinding, type TrivyRepoRef } from "./trivy-mapping.ts";
import { lodashVuln, trivyFixtureReport } from "./trivy-report.test-helpers.ts";

const REPO = { path: "/work/pay", urn: "github:acme/pay" };

function mapped(report: unknown, repo: TrivyRepoRef = REPO): TrivyFinding[] {
  const r = mapTrivyReport(report, repo);
  if (!r.ok) throw new Error(r.reason);
  return r.findings;
}

const byKind = (fs: TrivyFinding[], kind: string) => fs.filter((f) => f.metadata["kind"] === kind);

describe("mapTrivyReport: the allow-list", () => {
  test("no PLANT- value from any unread field reaches a title or metadata", () => {
    const findings = mapped(trivyFixtureReport());
    expect(findings.length).toBeGreaterThan(0);
    expect(JSON.stringify(findings)).not.toContain("PLANT-");
  });

  test("a vulnerability's metadata: exactly the allow-listed keys, as given", () => {
    const lodash = mapped(trivyFixtureReport()).find(
      (f) => f.metadata["vulnerability_id"] === "CVE-2020-8203",
    );
    expect(lodash?.title).toBe("CVE-2020-8203 in lodash");
    expect(lodash?.metadata).toEqual({
      kind: "vuln",
      repo_path: "/work/pay",
      repo_urn: "github:acme/pay",
      target: "package-lock.json",
      result_type: "npm",
      vulnerability_id: "CVE-2020-8203",
      vendor_ids: ["GHSA-p6mc-m468-83gw"],
      pkg_name: "lodash",
      pkg_path: null,
      installed_version: "4.17.15",
      fixed_version: "4.17.19",
      status: "fixed",
      severity: "HIGH",
      vuln_title: "nodejs-lodash: prototype pollution in zipObjectDeep function",
      primary_url: "https://avd.aquasec.com/nvd/cve-2020-8203",
    });
  });

  test("a comma-list FixedVersion is stored as given; a long title is capped at 200", () => {
    const log4j = mapped(trivyFixtureReport()).find(
      (f) => f.metadata["vulnerability_id"] === "CVE-2021-44228",
    );
    expect(log4j?.metadata["fixed_version"]).toBe("2.15.0, 2.3.1, 2.12.2");
    expect(log4j?.metadata["result_type"]).toBe("pom");
    expect(log4j?.metadata["vendor_ids"]).toEqual([]);
    expect(log4j?.metadata["primary_url"]).toBeNull();
    expect(String(log4j?.metadata["vuln_title"])).toHaveLength(200);
  });

  test("a misconfiguration's metadata: AVDID || ID, the cause lines, the resolution capped at 512", () => {
    const misconfigs = byKind(mapped(trivyFixtureReport()), "misconfig");
    const first = misconfigs.find((f) => f.metadata["misconfig_id"] === "AWS-0086");
    expect(first?.title).toBe("AWS-0086 in infra/main.tf");
    const { resolution, ...rest } = first?.metadata ?? {};
    expect(rest).toEqual({
      kind: "misconfig",
      repo_path: "/work/pay",
      repo_urn: "github:acme/pay",
      target: "infra/main.tf",
      result_type: "terraform",
      misconfig_id: "AWS-0086",
      resource: "aws_s3_bucket.probe",
      start_line: 1,
      end_line: 4,
      severity: "HIGH",
      primary_url: "https://avd.aquasec.com/misconfig/aws-0086",
    });
    expect(typeof resolution).toBe("string");
    expect(resolution as string).toHaveLength(512);
    const avd = misconfigs.find((f) => f.metadata["misconfig_id"] === "AVD-AWS-0087");
    // A fractional or negative line is not a line.
    expect(avd?.metadata["start_line"]).toBeNull();
    expect(avd?.metadata["end_line"]).toBeNull();
    expect(avd?.metadata["resolution"]).toBeNull();
  });

  test("only FAIL misconfigurations become items (PASS and EXCEPTION are dropped); a summary-only result yields none", () => {
    const ids = byKind(mapped(trivyFixtureReport()), "misconfig").map(
      (f) => f.metadata["misconfig_id"],
    );
    expect(ids.sort()).toEqual(["AVD-AWS-0087", "AWS-0086"]);
    expect(mapped(trivyFixtureReport()).some((f) => f.metadata["target"] === "infra")).toBe(false);
  });

  test("malformed entries are skipped and counted, never thrown", () => {
    const r = mapTrivyReport(trivyFixtureReport(), REPO);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // three bad vulnerabilities, one FAIL with no id, a Target-less result, a string result
    expect(r.skipped).toBe(6);
    expect(r.findings).toHaveLength(4);
  });

  test("a repository without a forge URN stores null", () => {
    const f = mapped(trivyFixtureReport(), { path: "/work/local", urn: null });
    expect(f.every((x) => x.metadata["repo_urn"] === null)).toBe(true);
  });
});

describe("mapTrivyReport: external ids", () => {
  const sha = (parts: unknown[]) =>
    createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

  test('the first 32 hex of sha256 over the JSON id array; a missing PkgPath is ""', () => {
    const lodash = mapped(trivyFixtureReport()).find(
      (f) => f.metadata["vulnerability_id"] === "CVE-2020-8203",
    );
    expect(lodash?.externalId).toBe(
      sha(["vuln", "/work/pay", "package-lock.json", "CVE-2020-8203", "lodash", "", "4.17.15"]),
    );
    const m = mapped(trivyFixtureReport()).find((f) => f.metadata["misconfig_id"] === "AWS-0086");
    expect(m?.externalId).toBe(
      sha(["misconfig", "/work/pay", "infra/main.tf", "AWS-0086", "aws_s3_bucket.probe", 1]),
    );
  });

  test("stable across runs, distinct across repos", () => {
    const a = mapped(trivyFixtureReport()).map((f) => f.externalId);
    expect(mapped(trivyFixtureReport()).map((f) => f.externalId)).toEqual(a);
    const b = mapped(trivyFixtureReport(), { path: "/work/other", urn: null }).map(
      (f) => f.externalId,
    );
    for (const id of b) expect(a).not.toContain(id);
  });

  test("two packages differing only in PkgPath get distinct ids", () => {
    const f = mapped(trivyFixtureReport({ extraPkgPath: "nested/node_modules/lodash" }));
    const lodash = f.filter((x) => x.metadata["vulnerability_id"] === "CVE-2020-8203");
    expect(lodash).toHaveLength(2);
    expect(new Set(lodash.map((x) => x.externalId)).size).toBe(2);
    expect(lodash.map((x) => x.metadata["pkg_path"]).sort()).toEqual([
      "nested/node_modules/lodash",
      null,
    ]);
  });

  test("a finding repeated in one report is mapped once", () => {
    const report = {
      SchemaVersion: 2,
      Results: [{ Target: "a", Type: "npm", Vulnerabilities: [lodashVuln(), lodashVuln()] }],
    };
    expect(mapped(report)).toHaveLength(1);
  });
});

describe("mapTrivyReport: what is not a report", () => {
  test("a clean repository (no Results key) maps to no findings", () => {
    expect(mapTrivyReport({ SchemaVersion: 2, ArtifactType: "filesystem" }, REPO)).toEqual({
      ok: true,
      findings: [],
      skipped: 0,
      capped: false,
    });
  });

  test("not an object, a wrong or absent schema version, or a non-array (or null) Results is refused", () => {
    for (const bad of [
      null,
      "x",
      [],
      {},
      { SchemaVersion: 3, Results: [] },
      { SchemaVersion: 2, Results: {} },
      { SchemaVersion: 2, Results: null },
    ]) {
      const r = mapTrivyReport(bad, REPO);
      expect(r.ok).toBe(false);
    }
  });

  test("past the per-repository cap: the first findings, and capped", () => {
    const vulns = Array.from({ length: 5 }, (_, i) => ({
      ...lodashVuln(),
      InstalledVersion: `1.0.${i}`,
    }));
    const r = mapTrivyReport(
      { SchemaVersion: 2, Results: [{ Target: "t", Vulnerabilities: vulns }] },
      REPO,
      3,
    );
    expect(r.ok && r.findings.length).toBe(3);
    expect(r.ok && r.capped).toBe(true);
    const meta = r.ok ? r.findings[0]?.metadata : undefined;
    expect(meta?.["result_type"]).toBeNull();
  });
});
