import { describe, expect, test } from "bun:test";

import { mapHubFinding } from "../../connectors/securityhub/hub-mapping.ts";
import {
  ACCOUNT,
  check,
  vulnerability,
} from "../../connectors/securityhub/testing/hub-findings.ts";
import { projectSecurityFinding } from "./projections.ts";

function project(raw: Record<string, unknown>) {
  const mapped = mapHubFinding(raw, { nowMs: 0, readRegion: "eu-west-1" });
  if (mapped.kind !== "finding") throw new Error(mapped.kind);
  const { service, type, externalId, metadata } = mapped.row;
  const projected = projectSecurityFinding({ service, type, externalId, metadata });
  if (projected === null) throw new Error("not projected");
  return projected;
}

describe("Security Hub", () => {
  test("a failed check: always open, without a repository, once per control and resource", () => {
    expect(project(check(1))).toMatchObject({
      source: "securityhub",
      kind: "misconfig",
      severity: "high",
      status: "open",
      repoUrn: null,
      projectRef: null,
      rule: "S3.8",
      dedupeKey: `securityhub|${ACCOUNT}|eu-west-1|arn:aws:s3:::invoices-1|S3.8`,
      exploitSignal: null,
    });
    // One control in two standards is two findings of AWS's and one of ours.
    const { Resources } = check(1);
    expect(project(check(2, { Resources })).dedupeKey).toBe(project(check(1)).dedupeKey);
    // A control about the whole account is failed per Region.
    const at = (Region: string) =>
      project(check(1, { Region, Resources: [{ Id: `AWS::::Account:${ACCOUNT}` }] })).dedupeKey;
    expect(at("eu-west-1")).not.toBe(at("us-east-1"));
    expect(project(check(1, { Resources: [] })).dedupeKey).toBeNull();
  });

  test("a vulnerability: its ids and versions, a package key only for a manager we know", () => {
    expect(project(vulnerability(1))).toMatchObject({
      kind: "vuln",
      severity: "critical",
      packageKey: null,
      packageVersion: "3.0.1",
      fixedVersion: "3.0.9",
      advisoryIds: ["CVE-2026-1234", "CVE-2026-1235"],
      exploitSignal: "exploit available",
      dedupeKey: null,
    });
    const keyOf = (PackageManager: string) =>
      project(
        vulnerability(1, {
          Vulnerabilities: [
            { Id: "CVE-1", VulnerablePackages: [{ Name: "Lib_A", PackageManager }] },
          ],
        }),
      ).packageKey;
    expect(["PYTHONPKG", "PIP", "NODEPKG", "GOMOD", "OS", "constructor"].map(keyOf)).toEqual([
      "pypi:lib-a",
      "pypi:lib-a",
      "npm:lib_a",
      "go:Lib_A",
      null,
      null,
    ]);
  });
});
