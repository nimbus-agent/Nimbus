// ── Fixtures, in the shape GitHub's annotations endpoint returns ───────────────────────────────

export interface RawAnnotation {
  path: string;
  start_line: number;
  annotation_level: string;
  title: string;
  message: string;
}

export function raw(
  level: string,
  title: string,
  message: string,
  path = ".github",
  line = 1200,
): RawAnnotation {
  return { path, start_line: line, annotation_level: level, title, message };
}

/** test-with-retry.ts: `::warning file=…,line=…,title=Flaky test::<name> (<type>)`. */
export const STRUCTURED = raw(
  "warning",
  "Flaky test",
  "toolgen.revoke > a saved tool does NOT come back (TimeoutError)",
  "packages/gateway/test/integration/toolgen/toolgen-revoke.test.ts",
  88,
);
/** The pre-#1676 shell loop: `::warning title=Flaky test::(fail) <name> [<ms>ms]`, no file. */
export const LEGACY = raw(
  "warning",
  "Flaky test",
  "(fail) install.ps1 installs from a served release [60001.66ms]",
  ".github",
  19021,
);
export const MASKED = raw(
  "warning",
  "Retry masked a failure",
  "windows-2025, 2/2: attempt 1 failed 1 test in 1 file; a re-run of only those 1 file passed.",
);
// Noise every legacy leg carries: the suite's own output printed workflow commands.
export const NOISE = [
  raw(
    "warning",
    "",
    "@nimbus-dev/connectors is pinned at 0.1.1; 0.1.4 is published",
    "packages/gateway/package.json",
    0,
  ),
  raw(
    "warning",
    "Scheduled credential work: PACKAGE_MANAGER_PAT",
    "PACKAGE_MANAGER_PAT — indeterminate",
  ),
  raw(
    "failure",
    "error: expect(received).toBe(expected)",
    "Expected: 1\nReceived: 2",
    "packages\\gateway\\x.test.ts",
    531,
  ),
  raw("notice", "bun install (Windows)", "7 s"),
];

// ── Runs and check runs ────────────────────────────────────────────────────────────────────────

export function runJson(
  id: number,
  event: string,
  conclusion: string | null,
  created: string,
  status = "completed",
) {
  return {
    id,
    event,
    status,
    conclusion,
    check_suite_id: id * 10,
    created_at: created,
    html_url: `https://github.com/o/r/actions/runs/${String(id)}`,
  };
}
