import { describe, expect, test } from "bun:test";
import { decideExitCode, formatScanPretty, parseSecurityArgs } from "./security.ts";
import { RESULT_FIXTURE } from "./testing/security.test-helpers.ts";

describe("parseSecurityArgs", () => {
  test("scan with no flags", () => {
    const parsed = parseSecurityArgs(["scan"]);
    expect(parsed.subcommand).toBe("scan");
    expect(parsed.json).toBe(false);
    expect(parsed.failOnFinding).toBe(false);
    expect(parsed.extended).toBe(false);
    expect(parsed.service).toBeUndefined();
  });

  test("scan with all flags", () => {
    const parsed = parseSecurityArgs([
      "scan",
      "--json",
      "--fail-on-finding",
      "--extended",
      "--service",
      "filesystem",
    ]);
    expect(parsed.json).toBe(true);
    expect(parsed.failOnFinding).toBe(true);
    expect(parsed.extended).toBe(true);
    expect(parsed.service).toBe("filesystem");
  });

  test("help subcommand", () => {
    expect(parseSecurityArgs(["help"]).subcommand).toBe("help");
  });

  test("--help and -h aliases resolve to the help subcommand", () => {
    expect(parseSecurityArgs(["--help"]).subcommand).toBe("help");
    expect(parseSecurityArgs(["-h"]).subcommand).toBe("help");
  });
});

describe("decideExitCode", () => {
  test("0 when fail-on-finding off, regardless of findings", () => {
    expect(decideExitCode(5, false)).toBe(0);
  });
  test("1 when fail-on-finding on and findings > 0", () => {
    expect(decideExitCode(1, true)).toBe(1);
  });
  test("0 when fail-on-finding on but zero findings", () => {
    expect(decideExitCode(0, true)).toBe(0);
  });
});

describe("formatScanPretty", () => {
  test("renders header + finding table + skipped connectors", () => {
    const out = formatScanPretty(RESULT_FIXTURE, { tty: false, noColor: true });
    expect(out).toContain("Scanned 12 items");
    expect(out).toContain("Skipped 3 items");
    expect(out).toContain("gmail");
    expect(out).toContain("aws_access_key");
    expect(out).toContain("AKIA****MPLE");
    expect(out).toContain("filesystem:src/config.ts");
  });

  test("renders blame attribution and fingerprint", () => {
    const out = formatScanPretty(RESULT_FIXTURE, { tty: false, noColor: true });
    expect(out).toContain("introduced by ada@x.dev");
    expect(out).toContain("cafef00dba11");
    expect(out).toContain(`fingerprint: ${"a".repeat(64)}`);
  });

  test("prints the backfill hint when a code_symbol finding lacks blame", () => {
    const noBlame = {
      ...RESULT_FIXTURE,
      findings: [{ ...RESULT_FIXTURE.findings[0]!, blame: null }],
      findings_count: 1,
    };
    const out = formatScanPretty(noBlame, { tty: false, noColor: true });
    expect(out).toContain("nimbus connector sync filesystem");
  });

  test("no findings — prints clean message", () => {
    const out = formatScanPretty(
      {
        ...RESULT_FIXTURE,
        items_skipped_depth: 0,
        findings_count: 0,
        findings: [],
        skipped_connectors: [],
      },
      { tty: false, noColor: true },
    );
    expect(out).toContain("0 findings");
    expect(out).not.toContain("Skipped");
  });

  test("renders without ANSI when noColor is true", () => {
    const out = formatScanPretty(RESULT_FIXTURE, { tty: true, noColor: true });
    expect(out.includes("\x1b[")).toBe(false);
  });

  test("does NOT leak the full secret in pretty output", () => {
    const out = formatScanPretty(RESULT_FIXTURE, { tty: false, noColor: true });
    expect(out).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  test("shows muted count when > 0", () => {
    const out = formatScanPretty(
      { ...RESULT_FIXTURE, muted_count: 2 },
      { tty: false, noColor: true },
    );
    expect(out).toContain("2 finding(s) muted");
  });

  test("muted_count absent → no muted line (covers the ?? 0 fallback)", () => {
    const { muted_count: _drop, ...noMuted } = RESULT_FIXTURE;
    const out = formatScanPretty(noMuted, { tty: false, noColor: true });
    expect(out).not.toContain("muted by");
    // header + findings still render
    expect(out).toContain("Nimbus security scan");
  });

  test("emits ANSI color when tty && !noColor (covers yellow/red/dim colored side)", () => {
    const out = formatScanPretty(
      { ...RESULT_FIXTURE, muted_count: 2 },
      { tty: true, noColor: false },
    );
    // red() wraps the pattern name in the findings table
    expect(out).toContain(`\x1b[31m`);
    // yellow() wraps the skipped-connectors line
    expect(out).toContain(`\x1b[33m`);
    // dim() wraps the muted line + blame + fingerprint
    expect(out).toContain(`\x1b[2m`);
    expect(out).toContain(`\x1b[0m`);
    expect(out).toContain("introduced by ada@x.dev");
  });

  test("colored output: no findings → clean message without ANSI table rows", () => {
    const out = formatScanPretty(
      {
        ...RESULT_FIXTURE,
        items_skipped_depth: 0,
        findings_count: 0,
        findings: [],
        skipped_connectors: [],
        muted_count: 0,
      },
      { tty: true, noColor: false },
    );
    expect(out).toContain("0 findings. Index appears clean");
    // No yellow skipped line and no red finding rows when nothing to report.
    expect(out).not.toContain(`\x1b[33m`);
    expect(out).not.toContain(`\x1b[31m`);
  });

  test("colored: blame with null author_email/name and null author_time_ms falls back", () => {
    const out = formatScanPretty(
      {
        ...RESULT_FIXTURE,
        findings_count: 1,
        items_skipped_depth: 0,
        skipped_connectors: [],
        findings: [
          (() => {
            const { fingerprint: _drop, ...base } = RESULT_FIXTURE.findings[0]!;
            return {
              ...base,
              blame: {
                commit_sha: "deadbeefcafe99",
                author_name: null,
                author_email: null,
                author_time_ms: null,
              },
            };
          })(),
        ],
      },
      { tty: true, noColor: false },
    );
    // author falls back to "unknown", time to "?"
    expect(out).toContain("introduced by unknown @ ?");
    expect(out).toContain("deadbeefcafe");
    // dim wrapping present (colored side)
    expect(out).toContain(`\x1b[2m`);
  });

  test("colored: code_symbol finding without blame triggers backfill hint (dim)", () => {
    const out = formatScanPretty(
      {
        ...RESULT_FIXTURE,
        findings_count: 1,
        items_skipped_depth: 0,
        skipped_connectors: [],
        findings: [
          (() => {
            const { fingerprint: _drop, ...base } = RESULT_FIXTURE.findings[0]!;
            return { ...base, blame: null };
          })(),
        ],
      },
      { tty: true, noColor: false },
    );
    expect(out).toContain("nimbus connector sync filesystem");
    expect(out).toContain(`\x1b[2m`);
  });
});
