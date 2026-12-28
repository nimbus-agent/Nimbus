/** What `nimbus init` will change in nimbus.toml, decided apart from doing it. */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { appendFilesystemRoot, hasFilesystemRoot } from "../../lib/toml-append.ts";
import type { InitOptions, InitPlan } from "./types.ts";

/** Pure decision step, so the behaviour is testable without touching disk. */
export function initPlan(opts: InitOptions): InitPlan {
  const repoRoot = resolve(opts.cwd);
  if (!existsSync(join(repoRoot, ".git"))) {
    return { kind: "no-repo" };
  }

  const tomlPath = join(opts.configDir, "nimbus.toml");
  if (existsSync(tomlPath) && hasFilesystemRoot(readFileSync(tomlPath, "utf8"), repoRoot)) {
    return { kind: "already-configured", repoRoot };
  }
  return { kind: "add-root", repoRoot };
}

/** Effects only. The append-only + backup contract lives in toml-append.ts. */
export function applyInitPlan(plan: InitPlan, opts: InitOptions): void {
  if (plan.kind !== "add-root") {
    return;
  }
  appendFilesystemRoot(opts.configDir, plan.repoRoot);
}
