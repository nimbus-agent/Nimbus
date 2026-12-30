import { describe, expect, test } from "bun:test";
import { asRecord } from "../unknown-record.ts";
import { type AlertList, alertExternalId, mapAlert } from "./alert-mapping.ts";
import {
  codeAlert,
  DOTCOM,
  dependabotAlert,
  type RawAlert,
  REPO,
  SYNCED_AT,
  secretAlert,
} from "./testing/alerts.ts";

const CTX = { repo: REPO, webOrigin: DOTCOM, syncedAt: SYNCED_AT };
const rowOf = (list: AlertList, raw: unknown, ctx = CTX) => mapAlert(list, raw, ctx)?.row;
const metaOf = (list: AlertList, raw: unknown) => rowOf(list, raw)?.metadata ?? {};
const within = (raw: RawAlert, key: string, over: RawAlert): RawAlert => ({
  ...raw,
  [key]: { ...(asRecord(raw[key]) ?? {}), ...over },
});

describe("mapAlert, a Dependabot alert", () => {
  test("becomes a vulnerability with a fixed set of fields", () => {
    expect(mapAlert("dependabot", dependabotAlert(), CTX)).toEqual({
      number: 11,
      open: true,
      changedMs: Date.parse("2026-07-23T02:53:06Z"),
      row: {
        service: "github_security",
        type: "vulnerability",
        externalId: "acme/api#dependabot-11",
        title: "Astro: XSS via unescaped attribute names",
        bodyPreview: "Astro: XSS via unescaped attribute names",
        url: "https://github.com/Acme/API/security/dependabot/11",
        canonicalUrl: "https://github.com/Acme/API/security/dependabot/11",
        modifiedAt: Date.parse("2026-07-23T02:53:06Z"),
        syncedAt: SYNCED_AT,
        metadata: {
          repo: "Acme/API",
          repo_urn: "github:acme/api",
          alert_number: 11,
          state: "open",
          created_at: "2026-07-21T16:54:51Z",
          updated_at: "2026-07-23T02:53:06Z",
          closed_at: null,
          closed_reason: null,
          severity: "high",
          ecosystem: "npm",
          package: "Astro",
          manifest_path: "packages/docs/package.json",
          scope: "runtime",
          relationship: "direct",
          classification: "general",
          ghsa_id: "GHSA-f48w-9m4c-m7f5",
          cve_id: "CVE-2026-59729",
          advisory_ids: ["GHSA-f48w-9m4c-m7f5", "CVE-2026-59729"],
          vulnerable_range: "< 7.0.6",
          fix_version: "7.0.6",
        },
      },
    });
  });

  test("malware is critical, whatever GitHub rates it", () => {
    const raw = within(dependabotAlert(), "security_advisory", { classification: "malware" });
    expect(metaOf("dependabot", raw)["severity"]).toBe("critical");
  });

  test("no fixed version yet, and the advisory's rating when the vulnerability has none", () => {
    const raw = within(dependabotAlert(), "security_vulnerability", {
      first_patched_version: null,
      severity: null,
    });
    expect(metaOf("dependabot", raw)).toMatchObject({ fix_version: null, severity: "medium" });
  });

  test.each([
    ["fixed", { fixed_at: "2026-07-24T00:00:00Z" }, null],
    [
      "dismissed",
      { dismissed_at: "2026-07-24T00:00:00Z", dismissed_reason: "not_used" },
      "not_used",
    ],
    ["auto_dismissed", { auto_dismissed_at: "2026-07-24T00:00:00Z" }, null],
  ])("%s says when and why", (state, over, reason) => {
    const mapped = mapAlert("dependabot", dependabotAlert({ state, ...over }), CTX);
    expect(mapped?.open).toBe(false);
    expect(mapped?.row?.metadata).toMatchObject({
      state,
      closed_at: "2026-07-24T00:00:00Z",
      closed_reason: reason,
    });
  });

  test("a reason that is not one of GitHub's words is not copied", () => {
    const raw = dependabotAlert({ state: "dismissed", dismissed_reason: "the key was 123" });
    expect(metaOf("dependabot", raw)["closed_reason"]).toBeNull();
  });
});

describe("mapAlert, a code scanning alert", () => {
  test("becomes a finding with a fixed set of fields", () => {
    const row = rowOf("code", codeAlert());
    expect(row).toMatchObject({
      type: "finding",
      externalId: "acme/api#code-298",
      title: "Incomplete multi-character sanitization",
    });
    expect(row?.metadata).toEqual({
      repo: "Acme/API",
      repo_urn: "github:acme/api",
      alert_number: 298,
      state: "open",
      created_at: "2026-12-28T15:44:46Z",
      updated_at: "2026-12-28T16:00:00Z",
      closed_at: null,
      closed_reason: null,
      severity: "high",
      tool: "CodeQL",
      rule: "js/incomplete-sanitization",
      file_path: "src/doc.ts",
      line: 33,
      cve_id: null,
    });
  });

  test("a CVE that a scanner uploaded keeps its number", () => {
    const raw = within(codeAlert(), "rule", { id: "CVE-2023-54404" });
    expect(metaOf("code", raw)).toMatchObject({ cve_id: "CVE-2023-54404" });
  });

  test("a rule without a security rating is about quality and is not stored", () => {
    const raw = within(codeAlert(), "rule", { security_severity_level: null });
    expect(mapAlert("code", raw, CTX)).toMatchObject({ number: 298, open: true, row: null });
  });

  test("a rule without a description is named by its id", () => {
    const raw = within(codeAlert(), "rule", { description: "" });
    expect(rowOf("code", raw)?.title).toBe("js/incomplete-sanitization");
  });
});

describe("mapAlert, a leaked secret", () => {
  test("becomes a secret incident without the secret", () => {
    const row = rowOf("secret", secretAlert());
    expect(row).toMatchObject({
      type: "secret_incident",
      externalId: "acme/api#secret-4",
      title: "Amazon AWS Access Key ID",
      modifiedAt: Date.parse("2026-12-01T10:00:00Z"),
    });
    expect(row?.metadata).toEqual({
      repo: "Acme/API",
      repo_urn: "github:acme/api",
      alert_number: 4,
      state: "open",
      created_at: "2026-12-01T10:00:00Z",
      updated_at: null,
      closed_at: null,
      closed_reason: null,
      severity: "high",
      secret_type: "aws_access_key_id",
      secret_type_name: "Amazon AWS Access Key ID",
      validity: "unknown",
      publicly_leaked: false,
      file_path: "config/dev.env",
      line: 3,
    });
  });

  test.each([
    [{ validity: "active" }, "critical"],
    [{ publicly_leaked: true }, "critical"],
    [{ validity: "inactive" }, "high"],
    [{ validity: null, publicly_leaked: null }, "high"],
  ])("%j is %s", (over, severity) => {
    expect(metaOf("secret", secretAlert(over))["severity"]).toBe(severity);
  });

  test("one that was not found in a file has no place", () => {
    const raw = secretAlert({ first_location_detected: { issue_title_url: "https://x" } });
    expect(metaOf("secret", raw)).toMatchObject({ file_path: null, line: null });
  });
});

/** Every text of `value` replaced by `marker`, except at the paths of `keep`. */
function planted(value: unknown, marker: string, keep: ReadonlySet<string>, path = ""): unknown {
  if (typeof value === "string") return keep.has(path) ? value : marker;
  if (Array.isArray(value)) return value.map((v) => planted(v, marker, keep, `${path}[]`));
  const rec = asRecord(value);
  if (rec === undefined) return value === null && !keep.has(path) ? marker : value;
  return Object.fromEntries(
    Object.entries(rec).map(([k, v]) => [
      k,
      planted(v, marker, keep, path === "" ? k : `${path}.${k}`),
    ]),
  );
}

describe("mapAlert copies nothing else", () => {
  // The free texts of GitHub's own that are copied on purpose. Everything else becomes the marker.
  const COPIED: Readonly<Record<AlertList, readonly string[]>> = {
    dependabot: [
      "dependency.manifest_path",
      "security_advisory.summary",
      "security_vulnerability.package.ecosystem",
      "security_vulnerability.package.name",
      "security_vulnerability.vulnerable_version_range",
      "security_vulnerability.first_patched_version.identifier",
      "state",
    ],
    code: [
      "rule.id",
      "rule.description",
      "rule.security_severity_level",
      "tool.name",
      "most_recent_instance.location.path",
      "state",
    ],
    secret: ["secret_type", "secret_type_display_name", "first_location_detected.path", "state"],
  };

  test.each([
    ["dependabot", dependabotAlert()],
    ["code", codeAlert()],
    ["secret", secretAlert()],
  ] as const)("of a %s alert", (list, raw) => {
    const marker = "sk-planted-0123456789";
    const row = rowOf(list, planted(raw, marker, new Set(COPIED[list])));
    expect(row).toBeDefined();
    expect(row).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain(marker);
  });

  test("an address on another host, with user info or in plain http is left out", () => {
    for (const html_url of [
      "https://evil.example/Acme/API/security/secret-scanning/4",
      "https://key@github.com/Acme/API/security/secret-scanning/4",
      "http://github.com/Acme/API/security/secret-scanning/4",
      "javascript:alert(1)",
      7,
    ]) {
      expect(rowOf("secret", secretAlert({ html_url }))?.url).toBeNull();
    }
  });

  test("the address of an Enterprise Server is kept for that server", () => {
    const url = "https://ghe.example.com/Acme/API/security/secret-scanning/4";
    const ctx = { ...CTX, webOrigin: "https://ghe.example.com" };
    expect(rowOf("secret", secretAlert({ html_url: url }), ctx)?.url).toBe(url);
  });

  test("long texts are cut", () => {
    const raw = within(dependabotAlert(), "security_advisory", { summary: "x".repeat(5000) });
    expect(rowOf("dependabot", raw)?.title.length).toBeLessThanOrEqual(300);
  });
});

describe("mapAlert refuses what it cannot read", () => {
  test.each([
    [null],
    ["text"],
    [[]],
    [{}],
    [secretAlert({ number: 0 })],
    [secretAlert({ number: 1.5 })],
    [secretAlert({ number: "4" })],
    [secretAlert({ state: "sleeping" })],
    [secretAlert({ state: null })],
  ])("%#", (raw: unknown) => {
    expect(mapAlert("secret", raw, CTX)).toBeNull();
  });

  test("without any time it is dated now", () => {
    const mapped = mapAlert("secret", secretAlert({ created_at: null }), CTX);
    expect(mapped?.changedMs).toBeNull();
    expect(mapped?.row?.modifiedAt).toBe(SYNCED_AT);
  });
});

test("alertExternalId does not depend on the spelling of the name", () => {
  expect(alertExternalId("Acme/API", "code", 3)).toBe(alertExternalId("acme/api", "code", 3));
});
