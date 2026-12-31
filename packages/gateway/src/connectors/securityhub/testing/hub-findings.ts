/** Findings as Security Hub's `get-findings` prints them, built from AWS's own description of the answer. */
import { ACCOUNT } from "../../guardduty/testing/findings.ts";

type Rec = Record<string, unknown>;

export { ACCOUNT };
export const PRODUCT = "arn:aws:securityhub:eu-west-1::product/aws/securityhub";
export const VULNERABILITY_TYPE = "Software and Configuration Checks/Vulnerabilities/CVE";

export const findingArn = (n: number, region = "eu-west-1"): string =>
  `arn:aws:securityhub:${region}:${ACCOUNT}:security-control/S3.8/finding/${String(n).padStart(8, "0")}`;

/** A failed check of one control on one bucket. */
export function check(n = 1, over: Rec = {}): Rec {
  return {
    SchemaVersion: "2018-10-08",
    Id: findingArn(n),
    ProductArn: PRODUCT,
    ProductName: "Security Hub",
    Region: "eu-west-1",
    GeneratorId: "security-control/S3.8",
    AwsAccountId: ACCOUNT,
    AwsAccountName: "production",
    Types: ["Software and Configuration Checks/Industry and Regulatory Standards"],
    CreatedAt: "2026-12-01T08:00:00.000Z",
    FirstObservedAt: "2026-12-01T07:00:00.000Z",
    UpdatedAt: "2026-12-30T08:00:00.000Z",
    Severity: { Label: "HIGH", Normalized: 70 },
    Title: "S3 general purpose buckets should block public access",
    Description: "This control checks whether a bucket blocks public access.",
    Resources: [
      {
        Type: "AwsS3Bucket",
        Id: `arn:aws:s3:::invoices-${String(n)}`,
        Partition: "aws",
        Region: "eu-west-1",
        Tags: { Service: "payments" },
      },
    ],
    Compliance: { Status: "FAILED", SecurityControlId: "S3.8" },
    Workflow: { Status: "NEW" },
    RecordState: "ACTIVE",
    ...over,
  };
}

/** A CVE that Amazon Inspector found on one instance. */
export function vulnerability(n = 1, over: Rec = {}): Rec {
  const { Compliance: _none, ...rest } = check(n);
  return {
    ...rest,
    Id: `arn:aws:inspector2:eu-west-1:${ACCOUNT}:finding/${String(n).padStart(8, "0")}`,
    ProductArn: "arn:aws:securityhub:eu-west-1::product/aws/inspector",
    ProductName: "Inspector",
    GeneratorId: "AWSInspector",
    Types: [VULNERABILITY_TYPE],
    Severity: { Label: "CRITICAL" },
    Title: "CVE-2026-1234 - openssl",
    Resources: [{ Type: "AwsEc2Instance", Id: `arn:aws:ec2:eu-west-1:${ACCOUNT}:instance/i-0abc` }],
    Vulnerabilities: [
      {
        Id: "CVE-2026-1234",
        RelatedVulnerabilities: ["CVE-2026-1235"],
        ExploitAvailable: "YES",
        VulnerablePackages: [
          { Name: "libssl", Version: "3.0.1", PackageManager: "OS" },
          { Name: "openssl", Version: "3.0.1", FixedInVersion: "3.0.9", PackageManager: "OS" },
          { Name: "other", Version: "1", FixedInVersion: "2", PackageManager: "OS" },
        ],
      },
    ],
    ...over,
  };
}
