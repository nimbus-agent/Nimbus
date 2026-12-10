import { describe, expect, test } from "bun:test";
import { stubReasonFor } from "./bench-cli.ts";
import { DESKTOP_APP_UNSET_REASON } from "./surfaces/bench-desktop-app.ts";
import { S9_STUB_REASON } from "./surfaces/bench-llm-roundtrip.ts";

/** Phase 9 slice 5c-2: S3 and S5 run only against a named built desktop app. */
describe("stubReasonFor — the desktop surfaces", () => {
  test("S3 and S5 are stubs until an app is named, and blank does not count", () => {
    for (const env of [{}, { NIMBUS_BENCH_DESKTOP_APP: "   " }]) {
      expect(stubReasonFor("S3", { env })).toBe(DESKTOP_APP_UNSET_REASON);
      expect(stubReasonFor("S5", { env })).toBe(DESKTOP_APP_UNSET_REASON);
    }
  });

  test("a named app drives S3 and S5 and leaves the other stubs alone", () => {
    const env = { NIMBUS_BENCH_DESKTOP_APP: "/apps/nimbus-desktop" };
    expect(stubReasonFor("S3", { env })).toBeUndefined();
    expect(stubReasonFor("S5", { env })).toBeUndefined();
    expect(stubReasonFor("S9", { env })).toBe(S9_STUB_REASON);
    expect(stubReasonFor("S4", { env })).toBeUndefined();
  });
});

describe("runBenchCli — the desktop surfaces read the injected env", () => {
  test("a named app reaches the S3 driver (here bun itself, which never prints the marker)", async () => {
    const { runBenchCli } = await import("./bench-cli.ts");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "bench-desktop-env-"));
    const out: string[] = [];
    const err: string[] = [];
    try {
      await runBenchCli(["--surface", "S3", "--gha", "--runs", "1"], {
        runId: "desktop-env",
        historyPath: join(dir, "history.jsonl"),
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
        env: { NIMBUS_BENCH_DESKTOP_APP: process.execPath },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const all = [...out, ...err].join("\n");
    // The driver ran the named app: it failed on the missing marker, not on a missing app.
    expect(all).toContain("before marker matched");
    expect(all).not.toContain(DESKTOP_APP_UNSET_REASON);
  }, 30_000);
});
