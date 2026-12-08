#!/usr/bin/env bun
/**
 * `bun run build` in `packages/cli`: compiles the CLI to `packages/cli/dist/nimbus` and, on macOS,
 * ad hoc re-signs it right after the compile, as the release workflow and the desktop dev stage
 * do (`scripts/lib/adhoc-sign.ts`). Without the re-sign a source-built CLI carries bun's own,
 * now invalid, signature. The re-sign never runs on another OS.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { adhocSignCommand } from "./lib/adhoc-sign.ts";

const cliPkgDir = join(import.meta.dir, "..", "packages", "cli");

/** Runs `cmd` in the CLI package; exits with its status when it fails. */
function runOrExit(cmd: readonly string[], what: string): void {
  const [file, ...args] = cmd;
  const r = spawnSync(file ?? "", args, { cwd: cliPkgDir, stdio: "inherit", env: process.env });
  const status = r.status ?? 1;
  if (status !== 0) {
    process.stderr.write(`compile-cli: ${what} failed.\n`);
    process.exit(status);
  }
}

runOrExit(
  [
    process.execPath,
    "build",
    "src/index.ts",
    "--target",
    "bun",
    "--compile",
    "--outfile",
    join("dist", "nimbus"),
    // Extra argv reaches `bun build`, as it did when `build` was the bare one-liner
    // (`bun run build --minify` in packages/cli).
    ...process.argv.slice(2),
  ],
  "the compile",
);
if (process.platform === "darwin") {
  runOrExit(
    adhocSignCommand(join(cliPkgDir, "dist", "nimbus"), "dev.nimbus.cli"),
    "the ad hoc re-sign (codesign)",
  );
}
