import { describe, expect, test } from "bun:test";
import { ACCESS_KEY } from "../guardduty/testing/findings.ts";
import { mapHubFinding } from "./hub-mapping.ts";
import {
  ACCOUNT,
  check,
  findingArn,
  PRODUCT,
  VULNERABILITY_TYPE,
  vulnerability,
} from "./testing/hub-findings.ts";

const NOW = Date.parse("2026-12-30T09:00:00Z");
const map = (raw: unknown) => mapHubFinding(raw, { nowMs: NOW, readRegion: "eu-west-1" });
function rowOf(raw: unknown) {
  const mapped = map(raw);
  if (mapped.kind !== "finding") throw new Error(`mapped as ${mapped.kind}`);
  return mapped.row;
}
const metaOf = (raw: unknown) => rowOf(raw).metadata as Record<string, unknown>;

describe("mapHubFinding", () => {
  test("a failed check, field by field", () => {
    expect(map(check())).toEqual({
      kind: "finding",
      id: findingArn(1),
      row: {
        service: "securityhub",
        type: "finding",
        externalId: findingArn(1),
        title: "S3 general purpose buckets should block public access",
        bodyPreview: "This control checks whether a bucket blocks public access.",
        url: null,
        canonicalUrl: null,
        modifiedAt: Date.parse("2026-12-30T08:00:00Z"),
        syncedAt: NOW,
        metadata: {
          kind: "misconfig",
          severity: "high",
          account_id: ACCOUNT,
          account_name: "production",
          region: "eu-west-1",
          read_region: "eu-west-1",
          resource_id: "arn:aws:s3:::invoices-1",
          resource_type: "AwsS3Bucket",
          resource_name: "invoices-1",
          resource_service: "payments",
          control_id: "S3.8",
          product_name: "Security Hub",
          first_seen_ms: Date.parse("2026-12-01T07:00:00Z"),
          updated_ms: Date.parse("2026-12-30T08:00:00Z"),
          advisory_ids: [],
          pkg_name: null,
          installed_version: null,
          fixed_version: null,
          package_manager: null,
          exploit_available: false,
          text_hash: expect.stringMatching(/^[0-9a-f]{16}$/),
        },
      },
    });
  });

  test("a vulnerability: its ids, and the first package that has a fix", () => {
    expect(metaOf(vulnerability())).toMatchObject({
      kind: "vuln",
      severity: "critical",
      control_id: "AWSInspector",
      resource_name: "i-0abc",
      advisory_ids: ["CVE-2026-1234", "CVE-2026-1235"],
      pkg_name: "openssl",
      installed_version: "3.0.1",
      fixed_version: "3.0.9",
      package_manager: "OS",
      exploit_available: true,
    });
    const unfixed = [{ Id: "CVE-1", VulnerablePackages: [{ Name: "a" }, { Name: "b" }] }];
    expect(metaOf(vulnerability(1, { Vulnerabilities: unfixed }))).toMatchObject({
      pkg_name: "a",
      fixed_version: null,
      exploit_available: false,
    });
    const noFix = ["NotAvailable", "None", "N/A", "-"].map((FixedInVersion) => ({
      Name: "a",
      FixedInVersion,
    }));
    const wordFirst = [
      { Id: "CVE-1", VulnerablePackages: [...noFix, { Name: "b", FixedInVersion: "v2" }] },
    ];
    expect(metaOf(vulnerability(1, { Vulnerabilities: wordFirst }))).toMatchObject({
      pkg_name: "b",
      fixed_version: "v2",
    });
    const onlyWords = [{ Id: "CVE-1", VulnerablePackages: noFix }];
    expect(metaOf(vulnerability(1, { Vulnerabilities: onlyWords }))["fixed_version"]).toBeNull();
    const many = [
      {
        Id: "CVE-0",
        RelatedVulnerabilities: Array.from({ length: 40 }, (_, i) => `CVE-${String(i)}`),
      },
    ];
    expect(metaOf(vulnerability(1, { Vulnerabilities: many }))["advisory_ids"]).toHaveLength(20);
  });

  test("a finding of both sorts is a vulnerability", () => {
    expect(metaOf(check(1, { Types: ["TTPs", VULNERABILITY_TYPE] }))["kind"]).toBe("vuln");
  });

  test("another vendor's id is unique only within its product", () => {
    expect(rowOf(check(1, { Id: "42" })).externalId).toBe(`${PRODUCT}/42`);
  });

  test("a sample is none, and is told apart from one that cannot be read", () => {
    expect(map(check(1, { Sample: true }))).toEqual({ kind: "sample" });
    expect(rowOf(check(1, { Sample: false })).title).not.toBe("");
  });

  test.each([
    ["no severity", { Severity: undefined }],
    ["a severity that was not asked for", { Severity: { Label: "LOW" } }],
    ["no title", { Title: " " }],
  ])("%s: unreadable, but known by its id", (_name, over) => {
    expect(map(check(1, over))).toEqual({ kind: "unreadable", id: findingArn(1) });
  });

  test.each([
    ["no object", 7],
    ["no id", check(1, { Id: undefined })],
    ["an id with a space", check(1, { Id: "arn:aws:x y" })],
    ["an id with a line break", check(1, { Id: "arn:aws:x\n" })],
    ["an id that is too long", check(1, { Id: `arn:aws:${"x".repeat(600)}` })],
    ["a vendor's id without its product", check(1, { Id: "42", ProductArn: undefined })],
  ])("%s: unreadable, and nobody knows which", (_name, raw) => {
    expect(map(raw)).toEqual({ kind: "unreadable", id: null });
  });

  test("the resource's name: its tag, else the application's, else the end of its id", () => {
    const named = (resource: Record<string, unknown>) =>
      metaOf(check(1, { Resources: [{ Type: "AwsAccount", ...resource }] }))["resource_name"];
    const Id = "arn:aws:ec2:eu-west-1:1:security-group/sg-1";
    expect(named({ Id, Tags: { Name: "front door" }, ApplicationName: "shop" })).toBe("front door");
    expect(named({ Id, ApplicationName: "shop" })).toBe("shop");
    expect(named({ Id })).toBe("sg-1");
    expect(named({ Id: `AWS::::Account:${ACCOUNT}` })).toBe(ACCOUNT);
    expect(named({})).toBeNull();
  });

  test("the resource's Region counts; one that is none is left out", () => {
    const at = (Region: unknown, own: unknown) =>
      metaOf(check(1, { Region: own, Resources: [{ Id: "x", Region }] }))["region"];
    expect(at("us-east-1", "eu-west-1")).toBe("us-east-1");
    expect(at("\u001b[2J", "eu-west-1")).toBe("eu-west-1");
    expect(at(undefined, "nowhere")).toBeNull();
  });

  test("of 32 resources the first; no resource is no error", () => {
    const Resources = Array.from({ length: 32 }, (_, i) => ({ Id: `r-${String(i)}`, Type: "T" }));
    expect(metaOf(check(1, { Resources }))["resource_id"]).toBe("r-0");
    expect(metaOf(check(1, { Resources: undefined }))["resource_id"]).toBeNull();
  });

  test("a changed title or description changes the hash, a new check time does not", () => {
    const hash = (over: Record<string, unknown>) => metaOf(check(1, over))["text_hash"];
    expect(hash({ Title: "other" })).not.toBe(hash({}));
    expect(hash({ Description: "other" })).not.toBe(hash({}));
    expect(hash({ UpdatedAt: "2026-12-31T08:00:00Z" })).toBe(hash({}));
  });

  test("a key and a line break in any kept field come out cut and on one line", () => {
    const evil = `x\n${ACCESS_KEY}\u001b[31m`;
    const raw = vulnerability(1, {
      Id: `arn:aws:x:${ACCESS_KEY}`,
      Title: evil,
      Description: evil,
      AwsAccountName: evil,
      ProductName: evil,
      GeneratorId: evil,
      Resources: [
        { Id: evil, Type: evil, Tags: { Name: evil, Service: evil }, ApplicationName: evil },
      ],
      Vulnerabilities: [
        {
          Id: evil,
          RelatedVulnerabilities: [`${evil}2`],
          VulnerablePackages: [
            { Name: evil, Version: evil, FixedInVersion: evil, PackageManager: evil },
          ],
        },
      ],
    });
    const stored = JSON.stringify(rowOf(raw));
    expect(stored).not.toContain(ACCESS_KEY);
    expect(stored).not.toMatch(/\\n|\\u001b/);
    expect(stored.split(`****${ACCESS_KEY.slice(-4)}`).length - 1).toBeGreaterThanOrEqual(15);
    const byKey = check(1, { Resources: [{ Type: "AwsIamAccessKey", Id: ACCESS_KEY }] });
    expect(JSON.stringify(rowOf(byKey))).not.toContain(ACCESS_KEY);
  });

  test("what is not listed is not stored", () => {
    const planted = "planted-text";
    const stored = JSON.stringify(
      rowOf(
        check(1, {
          Note: { Text: planted },
          ProductFields: { a: planted },
          UserDefinedFields: { a: planted },
          SourceUrl: `https://${planted}`,
          Remediation: { Recommendation: { Text: planted } },
          Resources: [{ Id: "r", Details: { Other: { a: planted } }, Tags: { secret: planted } }],
        }),
      ),
    );
    expect(stored).not.toContain(planted);
  });
});
