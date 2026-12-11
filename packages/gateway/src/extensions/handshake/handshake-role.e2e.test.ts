import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { join } from "node:path";

import { HANDSHAKE_DECLARED_ENV } from "../handshake-spec.ts";

const GATEWAY_INDEX = join(import.meta.dir, "..", "..", "index.ts");
const FIXTURE = join(import.meta.dir, "__fixtures__", "hello-child.ts");

// The one smoke test through the real entry: `index.ts` dispatches the sentinel to the role, which
// wires real stdio. Everything behind it is tested in-process in handshake-process.test.ts.
test("__nimbus-handshake refuses a banner child with exit 20", async () => {
  const child = spawn(
    process.execPath,
    [GATEWAY_INDEX, "__nimbus-handshake", process.execPath, FIXTURE, "banner"],
    {
      env: { ...process.env, [HANDSHAKE_DECLARED_ENV]: '["1"]' },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let stderr = "";
  child.stderr.on("data", (b: Buffer) => {
    stderr += b.toString("utf8");
  });
  let stdout = "";
  child.stdout.on("data", (b: Buffer) => {
    stdout += b.toString("utf8");
  });
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  expect(code).toBe(20);
  expect(stderr).toContain("nimbus-gateway: handshake refused for extension: not-json");
  expect(stdout).toBe("");
}, 15_000);
