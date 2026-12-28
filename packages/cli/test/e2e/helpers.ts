import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { platformEnv } from "../helpers/isolate-platform-env.ts";

export type CliResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

const CLI_ENTRY = fileURLToPath(new URL("../../src/index.ts", import.meta.url));

export async function runCli(args: string[]): Promise<CliResult> {
  const root = mkdtempSync(join(tmpdir(), "nimbus-cli-env-"));
  try {
    const proc = Bun.spawn({
      cmd: [process.execPath, "run", CLI_ENTRY, ...args],
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...platformEnv(root) },
    });
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    return { stdout, stderr, exitCode };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
