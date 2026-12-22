/** Runs dependency-cruiser in a child with the TypeScript 6 preload, and reads what it prints. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CruiseOutputError,
  type CruiseResult,
  isRecord,
  parseCruiseResult,
} from "./cruise-result.ts";

/** The Bun preload that pins dependency-cruiser's TypeScript compiler (see its header). */
export const PRELOAD_PATH = join(import.meta.dir, "..", "dependency-cruiser-ts6-preload.ts");

/** Where to cruise, with which config. The repo's own run is `repoInvocation(REPO_ROOT)`. */
export interface CruiseInvocation {
  readonly cwd: string;
  readonly config: string;
  readonly targets: readonly string[];
}

export function repoInvocation(repoRoot: string): CruiseInvocation {
  return { cwd: repoRoot, config: ".dependency-cruiser.cjs", targets: ["packages"] };
}

/** The dependency-cruiser CLI entry point, read from its manifest's `bin` rather than assumed. */
export function dependencyCruiserBin(repoRoot: string): string {
  const pkgDir = join(repoRoot, "node_modules", "dependency-cruiser");
  const manifestPath = join(pkgDir, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`dependency-cruiser is not installed at ${pkgDir}. Run \`bun install\`.`);
  }
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  const bin = isRecord(manifest) && isRecord(manifest["bin"]) ? manifest["bin"] : null;
  const entry = bin === null ? undefined : bin["dependency-cruiser"];
  if (typeof entry !== "string") {
    throw new Error(`${manifestPath} declares no "dependency-cruiser" bin entry`);
  }
  return join(pkgDir, entry);
}

export function cruiseArgv(repoRoot: string, invocation: CruiseInvocation): string[] {
  return [
    process.execPath,
    "--preload",
    PRELOAD_PATH,
    dependencyCruiserBin(repoRoot),
    "--config",
    invocation.config,
    "--no-progress",
    "--output-type",
    "json",
    ...invocation.targets,
  ];
}

export type CruiseRun =
  | { readonly ok: true; readonly result: CruiseResult; readonly stderr: string }
  | { readonly ok: false; readonly error: string };

/** Spawn one cruise and validate its JSON. Every failure to produce a result is a failed run. */
export function runCruise(repoRoot: string, invocation: CruiseInvocation): CruiseRun {
  const proc = Bun.spawnSync(cruiseArgv(repoRoot, invocation), {
    cwd: invocation.cwd,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const stderr = proc.stderr.toString().trim();
  if (proc.exitCode !== 0) {
    return { ok: false, error: `dependency-cruiser exited ${proc.exitCode}: ${stderr}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(proc.stdout.toString());
  } catch (err) {
    return { ok: false, error: `dependency-cruiser printed no JSON (${String(err)}): ${stderr}` };
  }
  try {
    return { ok: true, result: parseCruiseResult(raw), stderr };
  } catch (err) {
    if (err instanceof CruiseOutputError) return { ok: false, error: err.message };
    throw err;
  }
}
