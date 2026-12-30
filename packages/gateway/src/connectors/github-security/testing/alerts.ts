/**
 * The shapes of GitHub's three alert lists, taken field for field from real answers (Dependabot, code scanning) and from
 * GitHub's API description (secret scanning), with invented values. Test support.
 */

export type RawAlert = Record<string, unknown>;

export const REPO = "Acme/API";
export const DOTCOM = "https://github.com";
export const SYNCED_AT = Date.parse("2026-12-30T08:00:00Z");

const PERSON = {
  name: "Mona",
  email: "mona@example.com",
  login: "mona",
  id: 7,
  html_url: "https://github.com/mona",
  type: "User",
  site_admin: false,
};

export function dependabotAlert(over: RawAlert = {}): RawAlert {
  return {
    number: 11,
    state: "open",
    dependency: {
      package: { ecosystem: "npm", name: "Astro" },
      manifest_path: "packages/docs/package.json",
      scope: "runtime",
      relationship: "direct",
      version_requirement: "^6.4.7",
    },
    security_advisory: {
      ghsa_id: "GHSA-f48w-9m4c-m7f5",
      cve_id: "CVE-2026-59729",
      classification: "general",
      summary: "Astro: XSS via unescaped attribute names",
      description: "A long text",
      severity: "medium",
      identifiers: [
        { type: "GHSA", value: "GHSA-f48w-9m4c-m7f5" },
        { type: "CVE", value: "CVE-2026-59729" },
      ],
      references: [{ url: "https://nvd.nist.gov/vuln/detail/CVE-2026-59729" }],
      cvss: { score: 5.1, vector_string: "CVSS:4.0/AV:N" },
      cwes: [{ cwe_id: "CWE-79", name: "Cross-site scripting" }],
      published_at: "2026-07-20T23:21:58Z",
      updated_at: "2026-08-12T20:37:31Z",
      withdrawn_at: null,
      vulnerabilities: [],
    },
    security_vulnerability: {
      package: { ecosystem: "npm", name: "Astro" },
      severity: "high",
      vulnerable_version_range: "< 7.0.6",
      first_patched_version: { identifier: "7.0.6" },
    },
    url: "https://api.github.com/repos/Acme/API/dependabot/alerts/11",
    html_url: "https://github.com/Acme/API/security/dependabot/11",
    created_at: "2026-07-21T16:54:51Z",
    updated_at: "2026-07-23T02:53:06Z",
    dismissed_at: null,
    dismissed_by: null,
    dismissed_reason: null,
    dismissed_comment: null,
    fixed_at: null,
    auto_dismissed_at: null,
    dismissal_request: null,
    assignees: [],
    reachability: { verdict: "disabled" },
    ...over,
  };
}

export function codeAlert(over: RawAlert = {}): RawAlert {
  return {
    number: 298,
    created_at: "2026-12-28T15:44:46Z",
    updated_at: "2026-12-28T16:00:00Z",
    url: "https://api.github.com/repos/Acme/API/code-scanning/alerts/298",
    html_url: "https://github.com/Acme/API/security/code-scanning/298",
    instances_url: "https://api.github.com/repos/Acme/API/code-scanning/alerts/298/instances",
    state: "open",
    fixed_at: null,
    dismissed_by: null,
    dismissed_at: null,
    dismissed_reason: null,
    dismissed_comment: null,
    rule: {
      id: "js/incomplete-sanitization",
      name: "js/incomplete-sanitization",
      severity: "warning",
      security_severity_level: "high",
      description: "Incomplete multi-character sanitization",
      full_description: "A sanitizer that removes a sequence of characters",
      help: "# Help",
      tags: ["security"],
    },
    tool: { name: "CodeQL", version: "2.27.7", guid: null },
    most_recent_instance: {
      ref: "refs/heads/main",
      analysis_key: ".github/workflows/codeql.yml:analyze",
      category: "/language:javascript",
      environment: "{}",
      state: "open",
      commit_sha: "78baf48711fa225539beb6806464424ae2ab26e3",
      message: { text: "This string may still contain <script" },
      location: {
        path: "src/doc.ts",
        start_line: 33,
        end_line: 33,
        start_column: 1,
        end_column: 9,
      },
      classifications: [],
    },
    ...over,
  };
}

/** `secret` is there because GitHub sends it whenever `hide_secret` is not honoured. */
export function secretAlert(over: RawAlert = {}): RawAlert {
  return {
    number: 4,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: null,
    url: "https://api.github.com/repos/Acme/API/secret-scanning/alerts/4",
    html_url: "https://github.com/Acme/API/security/secret-scanning/4",
    locations_url: "https://api.github.com/repos/Acme/API/secret-scanning/alerts/4/locations",
    state: "open",
    resolution: null,
    resolved_at: null,
    resolved_by: null,
    resolution_comment: null,
    secret_type: "aws_access_key_id",
    secret_type_display_name: "Amazon AWS Access Key ID",
    provider: "AWS",
    provider_slug: "aws",
    secret: "the leaked value itself",
    push_protection_bypassed: true,
    push_protection_bypassed_by: PERSON,
    push_protection_bypassed_at: "2026-12-01T10:00:00Z",
    push_protection_bypass_request_reviewer: PERSON,
    push_protection_bypass_request_reviewer_comment: "it was key 123",
    push_protection_bypass_request_comment: "needed for the test: 123",
    push_protection_bypass_request_html_url: null,
    validity: "unknown",
    publicly_leaked: false,
    multi_repo: false,
    is_base64_encoded: false,
    first_location_detected: {
      path: "config/dev.env",
      start_line: 3,
      end_line: 3,
      start_column: 1,
      end_column: 20,
      blob_sha: "aa",
      blob_url: "https://api.github.com/repos/Acme/API/git/blobs/aa",
      commit_sha: "bb",
      commit_url: "https://api.github.com/repos/Acme/API/git/commits/bb",
    },
    has_more_locations: false,
    closure_request_comment: "please close, the key was 123",
    closure_request_reviewer_comment: "ok, 123",
    closure_request_reviewer: PERSON,
    ...over,
  };
}
