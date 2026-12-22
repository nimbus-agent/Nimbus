import { describe, expect, test } from "bun:test";
import { formatScanPretty, type SecurityScanResult } from "./security.ts";

const DAY = Date.UTC(2026, 0, 2);

const finding = {
  service: "filesystem",
  title: "t",
  pattern_category: "api_key" as const,
  match_offset: 0,
  context_snippet: "",
  modified_at_ms: DAY,
  url: null,
};

const RESULT: SecurityScanResult = {
  scanned_at_ms: DAY,
  items_scanned: 9,
  items_skipped_depth: 3,
  findings_count: 3,
  muted_count: 2,
  root: "/repo",
  cancelled: true,
  skipped_connectors: [
    { service: "gmail", depth: "metadata_only" },
    { service: "drive", depth: "metadata_only" },
  ],
  findings: [
    {
      ...finding,
      item_id: "a",
      type: "code_symbol",
      pattern_name: "aws_access_key",
      match_redacted: "AKIA**",
      fingerprint: "f1",
      blame: {
        commit_sha: "0123456789abcdef",
        author_name: "n",
        author_email: null,
        author_time_ms: null,
      },
    },
    { ...finding, item_id: "b", type: "code_symbol", pattern_name: "p", match_redacted: "m" },
    { ...finding, item_id: "c", type: "note", pattern_name: "p", match_redacted: "m", blame: null },
  ],
};

const row = (id: string, pattern: string, match: string): string =>
  `  ${id.padEnd(40)}  ${pattern.padEnd(24)}  ${match.padEnd(14)}  2026-01-02`;

describe("formatScanPretty, line for line", () => {
  test("every optional block, without colour", () => {
    expect(formatScanPretty(RESULT, { tty: false, noColor: false }).split("\n")).toEqual([
      "Nimbus security scan",
      "Scanned 9 items, 3 findings.",
      "Scoped to /repo.",
      "The scan was cancelled: these counts and findings cover only the items it reached.",
      "2 finding(s) muted by [security.allowlist].",
      "Skipped 3 items from connectors at metadata_only depth: gmail, drive.",
      "",
      "Findings:",
      row("a", "aws_access_key", "AKIA**"),
      "      introduced by n @ ? (0123456789ab)",
      "      fingerprint: f1  (add to [[security.allowlist]] to mute)",
      row("b", "p", "m"),
      row("c", "p", "m"),
      "",
      "3 findings. Review the locations above and rotate credentials if real.",
      "Tip: run `nimbus connector sync filesystem` to populate git-blame attribution.",
    ]);
  });

  test("nothing found", () => {
    const clean: SecurityScanResult = {
      scanned_at_ms: DAY,
      items_scanned: 1,
      items_skipped_depth: 0,
      findings_count: 0,
      findings: [],
      skipped_connectors: [],
    };
    expect(formatScanPretty(clean, { tty: false, noColor: false }).split("\n")).toEqual([
      "Nimbus security scan",
      "Scanned 1 items, 0 findings.",
      "",
      "0 findings. Index appears clean for the v1 pattern set.",
    ]);
  });

  test("the git-blame tip is only for code without blame", () => {
    const note = { ...finding, item_id: "c", type: "note", pattern_name: "p", match_redacted: "m" };
    const shown = formatScanPretty(
      { ...RESULT, findings_count: 1, findings: [note] },
      { tty: false, noColor: false },
    );
    expect(shown.split("\n").at(-1)).toBe(
      "1 findings. Review the locations above and rotate credentials if real.",
    );
  });
});
