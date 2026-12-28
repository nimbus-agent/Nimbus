/** A cancelled scan covers only the items it reached, so the CLI never calls it clean. */
import { describe, expect, test } from "bun:test";
import { decideExitCode, formatScanPretty, type SecurityScanResult } from "./security.ts";

const base: SecurityScanResult = {
  scanned_at_ms: 1,
  items_scanned: 3,
  items_skipped_depth: 0,
  findings_count: 0,
  findings: [],
  skipped_connectors: [],
};
const plain = { tty: false, noColor: true };

describe("a cancelled scan", () => {
  test("says it was cancelled and never that the index is clean", () => {
    const out = formatScanPretty({ ...base, cancelled: true }, plain);
    expect(out).toContain("The scan was cancelled");
    expect(out).not.toContain("appears clean");
  });

  test("exits 2 (incomplete), with or without --fail-on-finding", () => {
    expect(decideExitCode(0, false, true)).toBe(2);
    expect(decideExitCode(0, true, true)).toBe(2);
    expect(decideExitCode(4, true, true)).toBe(2);
  });

  test("a completed scan keeps its old exit codes", () => {
    expect(decideExitCode(0, true)).toBe(0);
    expect(decideExitCode(2, true, false)).toBe(1);
    expect(formatScanPretty({ ...base, cancelled: false }, plain)).toContain("appears clean");
  });

  test("a scoped scan names its folder", () => {
    expect(formatScanPretty({ ...base, root: "/repo/pkg" }, plain)).toContain(
      "Scoped to /repo/pkg",
    );
  });
});
