import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { platformEnv } from "../helpers/isolate-platform-env.ts";

const root = mkdtempSync(join(tmpdir(), "nimbus-cli-env-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("cli e2e smoke", () => {
  test("command module resolves without running CLI entry", async () => {
    const mod = await import("../../src/commands/index.ts");
    expect(mod).toBeDefined();
  });

  test("CLI help exits 0", async () => {
    const cliEntry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
    const proc = Bun.spawn({
      cmd: [process.execPath, "run", cliEntry, "help"],
      env: { ...process.env, ...platformEnv(root) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await proc.exited;
    expect(code).toBe(0);
  });
});
