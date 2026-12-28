import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const SCRIPT = join(import.meta.dir, "test-with-retry.ts");
const LINES = 60_000;

// Pipes are written synchronously on Windows, so nothing can be left behind there, and the slow
// reader needs a shell pipeline: `Bun.spawn` drains a child's pipe whether or not anyone reads it.
describe.skipIf(process.platform === "win32")("test-with-retry output", () => {
  test("a large last output reaches a slow reader complete, with the exit code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retry-output-"));
    try {
      // Far more than a pipe holds, printed just before the run ends.
      writeFileSync(
        join(dir, "big.test.ts"),
        `import { expect, test } from "bun:test";
test("prints a lot, then fails", () => {
  for (let i = 0; i < ${String(LINES)}; i++) console.log("line " + i + " " + "x".repeat(80));
  expect(1).toBe(2);
});
`,
      );
      const proc = Bun.spawn(
        [
          "sh",
          "-c",
          // The reader falls behind, as a CI log collector can.
          '{ "$@"; echo "exit=$?" >&2; } | { sleep 3; cat; }',
          "sh",
          process.execPath,
          SCRIPT,
          "--label=output",
          "--cap-seconds=120",
          `--report-dir=${dir}`,
          "--",
          "bun",
          "test",
          "./big.test.ts",
        ],
        {
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            PATH: `${dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
            GITHUB_STEP_SUMMARY: "",
          },
        },
      );
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      await proc.exited;
      expect(err).toContain("exit=1");
      // Both attempts print everything, and each is closed by the script's own last line.
      expect(out.split(`line ${String(LINES - 1)} `)).toHaveLength(3);
      expect(out.split("Ran 1 test across 1 file")).toHaveLength(3);
      expect(out.trimEnd().split("\n").at(-1)).toMatch(/^::(error|warning|[0-9a-f]{32}::)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
