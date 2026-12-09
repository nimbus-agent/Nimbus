#!/usr/bin/env bun
/**
 * `bun run build` in `packages/cli`: compiles the CLI to `packages/cli/dist/nimbus` (or a
 * forwarded `--outfile`) and, on macOS,
 * ad hoc re-signs it right after the compile, as the release workflow and the desktop dev stage
 * do (`scripts/lib/adhoc-sign.ts`). Without the re-sign a source-built CLI carries bun's own,
 * now invalid, signature. The re-sign never runs on another OS.
 */
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

import { adhocSignCommand } from "./lib/adhoc-sign.ts";
import { resolveCliBuildArgs } from "./lib/compile-cli-args.ts";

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

// Extra argv reaches `bun build`, as it did when `build` was the bare one-liner
// (`bun run build --minify` in packages/cli). A forwarded `--outfile` is resolved here, once, so
// the re-sign below signs the file the compile wrote.
const { outfile, rest } = resolveCliBuildArgs(process.argv.slice(2), join("dist", "nimbus"));
runOrExit(
  [
    process.execPath,
    "build",
    "src/index.ts",
    "--target",
    "bun",
    "--compile",
    "--outfile",
    outfile,
    ...rest,
  ],
  "the compile",
);
if (process.platform === "darwin") {
  runOrExit(
    adhocSignCommand(resolve(cliPkgDir, outfile), "dev.nimbus.cli"),
    "the ad hoc re-sign (codesign)",
  );
}
