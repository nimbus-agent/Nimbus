import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnWithLimits } from "./test-with-retry/spawn-attempt.ts";

const dir = mkdtempSync(join(tmpdir(), "retry-spawn-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bun = (source: string): string[] => [process.execPath, "-e", source];
const NEVER_ENDS = "setInterval(() => {}, 1000)";

describe("spawnWithLimits", () => {
  test("returns the command's exit code and keeps both streams in the log", async () => {
    const log = join(dir, "nested", "attempt-1.log");
    const result = await spawnWithLimits(
      bun('process.stdout.write("to-out\\n"); process.stderr.write("to-err\\n"); process.exit(7)'),
      { capSeconds: 60, silenceSeconds: undefined },
      log,
    );
    expect(result.code).toBe(7);
    expect(result.output).toContain("to-out");
    expect(result.output).toContain("to-err");
    expect(readFileSync(log, "utf8")).toBe(result.output);
  });

  test("kills a command that runs past the cap and exits 124", async () => {
    const result = await spawnWithLimits(
      bun(NEVER_ENDS),
      { capSeconds: 1, silenceSeconds: undefined },
      join(dir, "cap.log"),
    );
    expect(result.code).toBe(124);
  }, 30_000);

  test("kills a command that stays silent, long before its cap", async () => {
    const started = Date.now();
    const result = await spawnWithLimits(
      bun(NEVER_ENDS),
      { capSeconds: 600, silenceSeconds: 1 },
      join(dir, "silence.log"),
    );
    expect(result.code).toBe(124);
    expect(Date.now() - started).toBeLessThan(25_000);
  }, 30_000);

  test("lets a command that keeps printing run past the silence limit", async () => {
    // Six seconds in all, against a five-second limit on the gap between two outputs.
    const result = await spawnWithLimits(
      bun(
        'let n = 0; setInterval(() => { console.log("tick"); if (++n === 12) process.exit(0); }, 500)',
      ),
      { capSeconds: 600, silenceSeconds: 5 },
      join(dir, "ticking.log"),
    );
    expect(result.code).toBe(0);
  }, 60_000);
});
