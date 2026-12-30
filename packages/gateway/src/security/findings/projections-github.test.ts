import { describe, expect, test } from "bun:test";
import { snyk } from "../../agents/_lib/__fixtures__/security-seed.ts";
import { type AlertList, mapAlert } from "../../connectors/github-security/alert-mapping.ts";
import {
  codeAlert,
  DOTCOM,
  dependabotAlert,
  type RawAlert,
  REPO,
  SYNCED_AT,
  secretAlert,
} from "../../connectors/github-security/testing/alerts.ts";
import { asRecord } from "../../connectors/unknown-record.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { listFindingGroups } from "./finding-query.ts";
import { projectSecurityFinding } from "./projections.ts";
import { sourceLabel } from "./rank.ts";

function row(list: AlertList, raw: RawAlert) {
  const mapped = mapAlert(list, raw, { repo: REPO, webOrigin: DOTCOM, syncedAt: SYNCED_AT })?.row;
  if (mapped === undefined || mapped === null) throw new Error("not mapped");
  return mapped;
}

function finding(list: AlertList, raw: RawAlert) {
  const { service, type, externalId, metadata } = row(list, raw);
  return projectSecurityFinding({ service, type, externalId, metadata: metadata ?? {} });
}

const rule = (over: RawAlert): RawAlert => {
  const raw = codeAlert();
  return { ...raw, rule: { ...asRecord(raw["rule"]), ...over } };
};

const NONE = {
  packageKey: null,
  packageVersion: null,
  fixedVersion: null,
  projectRef: null,
  filePath: null,
  line: null,
  rule: null,
  confidence: null,
  exploitSignal: null,
  advisoryIds: [],
  dedupeKey: null,
};

describe("GitHub's alerts as findings", () => {
  test("a Dependabot alert", () => {
    expect(finding("dependabot", dependabotAlert())).toEqual({
      ...NONE,
      source: "github_security",
      kind: "vuln",
      severity: "high",
      rawSeverity: "high",
      status: "open",
      rawStatus: "open",
      repoUrn: "github:acme/api",
      packageKey: "npm:astro",
      fixedVersion: "7.0.6",
      filePath: "packages/docs/package.json",
      advisoryIds: ["CVE-2026-59729", "GHSA-F48W-9M4C-M7F5"],
    });
  });

  test("a code scanning alert", () => {
    expect(finding("code", codeAlert())).toEqual({
      ...NONE,
      source: "github_security",
      kind: "code",
      severity: "high",
      rawSeverity: "high",
      status: "open",
      rawStatus: "open",
      repoUrn: "github:acme/api",
      filePath: "src/doc.ts",
      line: 33,
      rule: "js/incomplete-sanitization",
      dedupeKey: "github:acme/api|src/doc.ts|js/incomplete-sanitization|33",
    });
  });

  test("a CVE in code scanning is a vulnerability without a package", () => {
    expect(finding("code", rule({ id: "CVE-2023-54404" }))).toMatchObject({
      kind: "vuln",
      advisoryIds: ["CVE-2023-54404"],
      packageKey: null,
      dedupeKey: null,
    });
  });

  test("a leaked secret", () => {
    expect(finding("secret", secretAlert())).toEqual({
      ...NONE,
      source: "github_security",
      kind: "secret",
      severity: "high",
      // GitHub gives none: this is Nimbus's own rating.
      rawSeverity: null,
      status: "open",
      rawStatus: "open",
      repoUrn: "github:acme/api",
      filePath: "config/dev.env",
      line: 3,
      rule: "aws_access_key_id",
    });
  });

  test.each([
    [{ validity: "active" }, "valid secret"],
    [{ publicly_leaked: true }, "publicly leaked secret"],
    [{ validity: "active", state: "resolved", resolution: "revoked" }, null],
  ])("the secret %j can be used by others: %s", (over, signal) => {
    expect(finding("secret", secretAlert(over))?.exploitSignal ?? null).toBe(signal);
  });

  test.each([
    ["dependabot", dependabotAlert({ state: "fixed" }), "resolved"],
    ["dependabot", dependabotAlert({ state: "dismissed" }), "suppressed"],
    ["dependabot", dependabotAlert({ state: "auto_dismissed" }), "suppressed"],
    ["code", codeAlert({ state: "fixed" }), "resolved"],
    ["code", codeAlert({ state: "dismissed" }), "suppressed"],
    ["secret", secretAlert({ state: "resolved", resolution: null }), "resolved"],
    ["secret", secretAlert({ state: "resolved", resolution: "revoked" }), "resolved"],
    ["secret", secretAlert({ state: "resolved", resolution: "false_positive" }), "suppressed"],
    ["secret", secretAlert({ state: "resolved", resolution: "wont_fix" }), "suppressed"],
    ["secret", secretAlert({ state: "resolved", resolution: "used_in_tests" }), "suppressed"],
  ] as const)("%s %#: status", (list, raw, status) => {
    expect(finding(list, raw)?.status).toBe(status);
  });

  test.each([
    ["pip", "pypi"],
    ["rust", "cargo"],
    ["rubygems", "gem"],
    ["erlang", "hex"],
    ["go", "go"],
  ])("the ecosystem %s is %s, as the other scanners say", (ecosystem, key) => {
    const raw = dependabotAlert();
    const vulnerability = {
      ...asRecord(raw["security_vulnerability"]),
      package: { ecosystem, name: "thing" },
    };
    expect(
      finding("dependabot", { ...raw, security_vulnerability: vulnerability })?.packageKey,
    ).toBe(`${key}:thing`);
  });

  test("is called GitHub", () => {
    expect(sourceLabel("github_security")).toBe("GitHub");
  });
});

describe("beside other scanners", () => {
  test("Dependabot and Snyk on one package, CVE and repository are one finding", () => {
    const db = openMigratedMemoryDb();
    try {
      snyk(db, { id: "1", repo: "acme/api", pkg: "astro", cve: "CVE-2026-59729" });
      upsertIndexedItem(db, row("dependabot", dependabotAlert()));
      const groups = listFindingGroups(db, { projectRepos: {} });
      expect(groups.map((g) => [...g.sources].sort())).toEqual([["github_security", "snyk"]]);
    } finally {
      db.close();
    }
  });

  test("two secrets in one file stay two", () => {
    const db = openMigratedMemoryDb();
    try {
      upsertIndexedItem(db, row("secret", secretAlert()));
      upsertIndexedItem(db, row("secret", secretAlert({ number: 5 })));
      expect(listFindingGroups(db, { projectRepos: {} })).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});
