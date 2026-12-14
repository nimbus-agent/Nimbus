// A Trivy 0.77 `fs` JSON report (Task 3.0 (f) shape) carrying every field the mapping reads plus
// `PLANT-` values in every field it must never read. Shared by the mapping and pass tests.

export interface FixtureOptions {
  /** Replaces the lodash vulnerability's fixed version (the "fix" a rescan sees). */
  readonly lodashFixed?: boolean;
  readonly extraPkgPath?: string;
  /** Leaves out the six malformed entries (a report Trivy itself would write). */
  readonly wellFormed?: boolean;
}

const PLANT_CODE = {
  Lines: [
    {
      Number: 2,
      Content: 'access_key = "PLANT-CODE-CONTENT"',
      IsCause: true,
      Annotation: "PLANT-ANNOTATION",
      Truncated: false,
      Highlighted: "\u001b[0mPLANT-CODE-HIGHLIGHTED",
      FirstCause: true,
      LastCause: true,
    },
  ],
};

export function lodashVuln(pkgPath?: string): Record<string, unknown> {
  return {
    VulnerabilityID: "CVE-2020-8203",
    VendorIDs: ["GHSA-p6mc-m468-83gw", 7, ""],
    PkgID: "lodash@4.17.15 PLANT-PKGID",
    PkgName: "lodash",
    ...(pkgPath === undefined ? {} : { PkgPath: pkgPath }),
    PkgIdentifier: { PURL: "pkg:npm/lodash@4.17.15?PLANT-PURL", UID: "PLANT-UID" },
    InstalledVersion: "4.17.15",
    FixedVersion: "4.17.19",
    Status: "fixed",
    SeveritySource: "PLANT-SEVERITY-SOURCE",
    PrimaryURL: "https://avd.aquasec.com/nvd/cve-2020-8203",
    DataSource: { ID: "PLANT-DS", Name: "PLANT-DS-NAME", URL: "https://PLANT-DS" },
    Fingerprint: "PLANT-FINGERPRINT",
    Title: "nodejs-lodash: prototype pollution in zipObjectDeep function",
    Description: "PLANT-DESCRIPTION",
    Severity: "HIGH",
    CweIDs: ["PLANT-CWE"],
    VendorSeverity: { "PLANT-VENDOR": 3 },
    CVSS: { nvd: { V3Vector: "PLANT-CVSS" } },
    References: ["https://PLANT-REFERENCE"],
    PublishedDate: "PLANT-DATE",
    LastModifiedDate: "PLANT-DATE",
    PlantUnknownField: "PLANT-UNKNOWN",
  };
}

export function trivyFixtureReport(opts: FixtureOptions = {}): Record<string, unknown> {
  const npmVulns: unknown[] = opts.lodashFixed === true ? [] : [lodashVuln()];
  if (opts.extraPkgPath !== undefined) npmVulns.push(lodashVuln(opts.extraPkgPath));
  const bad = (xs: unknown[]): unknown[] => (opts.wellFormed === true ? [] : xs);
  return {
    SchemaVersion: 2,
    Trivy: { Version: "0.77.0" },
    ReportID: "PLANT-REPORT-ID",
    CreatedAt: "2026-12-14T00:00:00Z",
    ArtifactName: "/repo PLANT-ARTIFACT",
    ArtifactType: "filesystem",
    PlantTopLevel: "PLANT-TOP",
    Results: [
      {
        Target: "java/pom.xml",
        Class: "lang-pkgs",
        Type: "pom",
        Packages: [{ Name: "PLANT-PACKAGE" }],
        Vulnerabilities: [
          {
            VulnerabilityID: "CVE-2021-44228",
            PkgName: "org.apache.logging.log4j:log4j-core",
            InstalledVersion: "2.14.1",
            FixedVersion: "2.15.0, 2.3.1, 2.12.2",
            Status: "fixed",
            Severity: "CRITICAL",
            Title: `log4j ${"x".repeat(400)}`,
            Description: "PLANT-DESCRIPTION-2",
          },
          // malformed: no package name, a numeric id
          ...bad([
            { VulnerabilityID: "CVE-1", InstalledVersion: "1" },
            { VulnerabilityID: 5, PkgName: "p", InstalledVersion: "1" },
            "not an object",
          ]),
        ],
      },
      { Target: "package-lock.json", Class: "lang-pkgs", Type: "npm", Vulnerabilities: npmVulns },
      // A directory-level config result: a summary only, no Misconfigurations, no item.
      {
        Target: "infra",
        Class: "config",
        Type: "terraform",
        MisconfSummary: { Successes: 52, Failures: 0 },
      },
      {
        Target: "infra/main.tf",
        Class: "config",
        Type: "terraform",
        MisconfSummary: { Successes: 0, Failures: 9 },
        Misconfigurations: [
          {
            Type: "Terraform Security Check",
            ID: "AWS-0086",
            Title: "PLANT-MISCONFIG-TITLE",
            Description: "PLANT-MISCONFIG-DESCRIPTION",
            Message: "PLANT-MESSAGE",
            Namespace: "PLANT-NAMESPACE",
            Query: "PLANT-QUERY",
            Resolution: `Enable blocking any PUT calls with a public ACL specified ${"r".repeat(700)}`,
            Severity: "HIGH",
            PrimaryURL: "https://avd.aquasec.com/misconfig/aws-0086",
            References: ["https://PLANT-MISCONFIG-REFERENCE"],
            Status: "FAIL",
            CauseMetadata: {
              Resource: "aws_s3_bucket.probe",
              Provider: "AWS",
              Service: "s3",
              StartLine: 1,
              EndLine: 4,
              Code: PLANT_CODE,
            },
            Traces: ["PLANT-TRACE"],
          },
          {
            ID: "AWS-0087",
            AVDID: "AVD-AWS-0087",
            Message: "PLANT-MESSAGE-2",
            Severity: "UNKNOWN",
            Status: "FAIL",
            CauseMetadata: {
              Resource: "aws_s3_bucket.probe",
              StartLine: 1.5,
              EndLine: -1,
              Code: PLANT_CODE,
            },
          },
          {
            ID: "AWS-0001",
            Status: "PASS",
            Message: "PLANT-PASS",
            CauseMetadata: { Code: PLANT_CODE },
          },
          { ID: "AWS-0002", Status: "EXCEPTION", Message: "PLANT-EXCEPTION" },
          ...bad([{ Status: "FAIL", Message: "PLANT-NO-ID" }]),
        ],
      },
      {
        Target: "config/.env",
        Class: "secret",
        Secrets: [
          {
            RuleID: "aws-access-key-id",
            Title: "PLANT-SECRET-TITLE",
            Match: "AWS_ACCESS_KEY_ID=PLANT-SECRET-MATCH",
            Code: PLANT_CODE,
          },
        ],
      },
      {
        Target: "LICENSE",
        Class: "license-file",
        Licenses: [{ Name: "PLANT-LICENSE", Text: "PLANT-LICENSE-TEXT" }],
      },
      ...bad([{ Class: "lang-pkgs", Type: "npm", Vulnerabilities: [lodashVuln()] }]),
      ...bad(["PLANT-RESULT-STRING"]),
    ],
  };
}
