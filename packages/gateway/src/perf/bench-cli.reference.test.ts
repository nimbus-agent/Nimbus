import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runBenchCli } from "./bench-cli.ts";

let dir = "";
let historyPath = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bench-cli-ref-"));
  historyPath = join(dir, "history.jsonl");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("runBenchCli --reference", () => {
  test("with no confirmation hook the protocol is treated as unconfirmed: exit 2, nothing recorded", async () => {
    const stderr: string[] = [];
    const exit = await runBenchCli(["--surface", "S1", "--runs", "1", "--reference"], {
      runId: "ref-default",
      historyPath,
      stdout: () => {},
      stderr: (s) => stderr.push(s),
    });
    expect(exit).toBe(2);
    expect(stderr).toEqual([
      "Reference-run protocol checklist not confirmed. Refusing to record. See spec §4.2.",
    ]);
    expect(existsSync(historyPath)).toBe(false);
  });

  test("an async confirmation lets the run through and the line is tagged reference-protocol compliant", async () => {
    const exit = await runBenchCli(["--surface", "S1", "--runs", "1", "--reference"], {
      runId: "ref-ok",
      historyPath,
      stdout: () => {},
      stderr: () => {},
      confirmReferenceProtocol: async () => true,
      resolveGitSha: () => "abc123",
      surfaceDriverOverrides: { S1: async () => [3] },
    });
    expect(exit).toBe(0);
    const line = JSON.parse(readFileSync(historyPath, "utf8").trim()) as Record<string, unknown>;
    expect(line["runner"]).toBe("reference-m1air");
    expect(line["reference_protocol_compliant"]).toBe(true);
    expect(line["nimbus_git_sha"]).toBe("abc123");
  });

  test("a non-reference run carries no compliance flag", async () => {
    await runBenchCli(["--surface", "S1", "--runs", "1", "--gha"], {
      runId: "gha",
      historyPath,
      stdout: () => {},
      surfaceDriverOverrides: { S1: async () => [3] },
    });
    const line = JSON.parse(readFileSync(historyPath, "utf8").trim()) as Record<string, unknown>;
    expect("reference_protocol_compliant" in line).toBe(false);
  });
});
