import { describe, expect, test } from "bun:test";
import { PROJECTED_ITEM_TYPES, projectSecurityFinding } from "./projections.ts";

const trivy = (metadata: Record<string, unknown>) =>
  projectSecurityFinding({ service: "trivy", type: "finding", externalId: "x", metadata });

/** A vulnerability item's metadata as the Trivy pass stores it. */
const vuln = (over: Record<string, unknown> = {}) => ({
  kind: "vuln",
  repo_path: "/home/me/src/pay",
  repo_urn: "github:acme/pay",
  target: "package-lock.json",
  result_type: "npm",
  vulnerability_id: "cve-2021-23337",
  vendor_ids: ["GHSA-35jh-r3h4-6jhm", "NSWG-ECO-1"],
  pkg_name: "Lodash",
  pkg_path: null,
  installed_version: "4.17.20",
  fixed_version: "4.17.21",
  status: "fixed",
  severity: "HIGH",
  vuln_title: "lodash: command injection",
  primary_url: "https://avd.aquasec.com/nvd/cve-2021-23337",
  ...over,
});

/** A misconfiguration item's metadata as the Trivy pass stores it. */
const misconfig = (over: Record<string, unknown> = {}) => ({
  kind: "misconfig",
  repo_path: "/home/me/src/pay",
  repo_urn: "github:acme/pay",
  target: "infra/main.tf",
  result_type: "terraform",
  misconfig_id: "AWS-0086",
  resource: "aws_s3_bucket.logs",
  start_line: 3,
  end_line: 9,
  severity: "MEDIUM",
  primary_url: "https://avd.aquasec.com/misconfig/aws-0086",
  resolution: "Enable blocking any PUT calls with a public ACL specified",
  ...over,
});

describe("trivy:finding projection", () => {
  test("is registered, so the store and the brief's coverage read it", () => {
    expect(PROJECTED_ITEM_TYPES).toContainEqual({ service: "trivy", type: "finding" });
  });

  test("a vulnerability", () => {
    expect(trivy(vuln())).toEqual({
      source: "trivy",
      kind: "vuln",
      severity: "high",
      rawSeverity: "HIGH",
      status: "open",
      rawStatus: null,
      packageKey: "npm:lodash",
      packageVersion: "4.17.20",
      fixedVersion: "4.17.21",
      repoUrn: "github:acme/pay",
      projectRef: "trivy:/home/me/src/pay",
      filePath: null,
      line: null,
      rule: null,
      confidence: null,
      exploitSignal: null,
      advisoryIds: ["CVE-2021-23337", "GHSA-35JH-R3H4-6JHM", "NSWG-ECO-1"],
      dedupeKey: null,
    });
  });

  test("a misconfiguration", () => {
    expect(trivy(misconfig())).toEqual({
      source: "trivy",
      kind: "misconfig",
      severity: "medium",
      rawSeverity: "MEDIUM",
      status: "open",
      rawStatus: null,
      packageKey: null,
      packageVersion: null,
      fixedVersion: null,
      repoUrn: "github:acme/pay",
      projectRef: "trivy:/home/me/src/pay",
      filePath: "infra/main.tf",
      line: 3,
      rule: "AWS-0086",
      confidence: null,
      exploitSignal: null,
      advisoryIds: [],
      dedupeKey: "github:acme/pay|infra/main.tf|AWS-0086|3",
    });
  });

  test("a misconfiguration without a line or a repository", () => {
    const p = trivy(misconfig({ start_line: null, repo_urn: null }));
    expect(p?.line).toBeNull();
    expect(p?.repoUrn).toBeNull();
    expect(p?.dedupeKey).toBeNull();
    expect(trivy(misconfig({ start_line: null }))?.dedupeKey).toBe(
      "github:acme/pay|infra/main.tf|AWS-0086|",
    );
  });

  const ecosystems: Array<[string, string]> = [
    ["npm", "npm:lodash"],
    ["yarn", "npm:lodash"],
    ["pnpm", "npm:lodash"],
    ["bun", "npm:lodash"],
    ["pip", "pypi:lodash"],
    ["pipenv", "pypi:lodash"],
    ["poetry", "pypi:lodash"],
    ["uv", "pypi:lodash"],
    ["gomod", "go:Lodash"],
    ["gobinary", "go:Lodash"],
    ["cargo", "cargo:lodash"],
    ["rustbinary", "cargo:lodash"],
    ["bundler", "gem:lodash"],
    ["gemspec", "gem:lodash"],
    ["composer", "composer:lodash"],
    ["jar", "maven:lodash"],
    ["pom", "maven:lodash"],
    ["gradle", "maven:lodash"],
    ["sbt", "maven:lodash"],
    ["nuget", "nuget:lodash"],
    ["dotnet-core", "nuget:lodash"],
    ["conan", "conan:lodash"],
    ["cocoapods", "cocoapods:lodash"],
    ["swift", "swift:lodash"],
    ["pub", "pub:lodash"],
    ["hex", "hex:lodash"],
  ];
  test.each(ecosystems)("result type %s gives the package key %s", (type, key) => {
    expect(trivy(vuln({ result_type: type }))?.packageKey).toBe(key);
  });

  test("the Python names normalize as Snyk's do, so the two can merge", () => {
    const p = trivy(vuln({ result_type: "poetry", pkg_name: "Django_Rest" }));
    expect(p?.packageKey).toBe("pypi:django-rest");
  });

  test("an unmapped type (an OS package) or no type gives a NULL package key, never unknown:", () => {
    for (const result_type of ["alpine", "debian", "", null, 7, "constructor", "__proto__"]) {
      expect(trivy(vuln({ result_type }))?.packageKey).toBeNull();
    }
  });

  test("vendor ids join the advisory ids, deduplicated, upper-cased and sorted", () => {
    const p = trivy(
      vuln({
        vulnerability_id: "GHSA-aaaa",
        vendor_ids: ["ghsa-aaaa", "", 5, "  ", "DLA-1"],
      }),
    );
    expect(p?.advisoryIds).toEqual(["DLA-1", "GHSA-AAAA"]);
    expect(trivy(vuln({ vendor_ids: "CVE-1" }))?.advisoryIds).toEqual(["CVE-2021-23337"]);
    expect(trivy(vuln({ vulnerability_id: null, vendor_ids: [] }))?.advisoryIds).toEqual([]);
  });

  test("UNKNOWN severity, or none, is info", () => {
    const p = trivy(vuln({ severity: "UNKNOWN" }));
    expect(p?.severity).toBe("info");
    expect(p?.rawSeverity).toBe("UNKNOWN");
    expect(trivy(misconfig({ severity: null }))?.severity).toBe("info");
  });

  test("a NULL repository, or a stored URN that is not a forge URN, is no repository", () => {
    expect(trivy(vuln({ repo_urn: null }))?.repoUrn).toBeNull();
    for (const repo_urn of ["https://github.com/acme/pay", "gitea:acme/pay", "github:acme", 4]) {
      expect(trivy(vuln({ repo_urn }))?.repoUrn).toBeNull();
    }
    expect(trivy(vuln({ repo_urn: "GitHub:Acme/Pay" }))?.repoUrn).toBe("github:acme/pay");
  });

  test("the project ref is the repository path, or none without one", () => {
    expect(trivy(vuln({ repo_path: null }))?.projectRef).toBeNull();
  });

  test("a row of another kind projects to nothing", () => {
    expect(trivy(vuln({ kind: "secret" }))).toBeNull();
    expect(trivy({})).toBeNull();
  });
});
