#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";

/**
 * From a list of changed paths, keep only the files Stryker may mutate:
 * TypeScript under packages/gateway/src/ that is neither a test nor test support
 * (`testing/`, `*.test-helpers.ts`). Paths are normalized to forward slashes so
 * the filter works on Windows `git diff` output too.
 */
export function filterMutableFiles(changed: readonly string[]): string[] {
  return changed
    .map((p) => p.replaceAll("\\", "/"))
    .filter(
      (p) =>
        p.startsWith("packages/gateway/src/") &&
        p.endsWith(".ts") &&
        !p.endsWith(".test.ts") &&
        !p.endsWith(".test-helpers.ts") &&
        !p.includes("/testing/") &&
        !p.endsWith(".spec.ts"),
    );
}

/**
 * A changed file's own tests among the names in its folder: `foo.ts` is tested by `foo.test.ts` and
 * `foo.edges.test.ts`, not by `foo-bar.test.ts`. `security-invariants/` has none here: its tests read the source as
 * text, and Stryker's changes break them.
 */
export function ownTests(file: string, siblings: readonly string[]): string[] {
  const dir = posix.dirname(file);
  if (`${dir}/`.includes("/security-invariants/")) return [];
  const stem = `${posix.basename(file, ".ts")}.`;
  return siblings
    .filter((name) => name.startsWith(stem) && name.endsWith(".test.ts"))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => `${dir}/${name}`);
}

export interface MutationPlan {
  /** One Stryker run per file: a file is judged by its own tests only. */
  readonly runs: readonly { readonly file: string; readonly tests: readonly string[] }[];
  /** Changed files with no test beside them: nothing could notice a mutation, so they are named and left alone. */
  readonly untested: readonly string[];
}

export function planMutation(
  files: readonly string[],
  namesIn: (dir: string) => readonly string[],
): MutationPlan {
  const all = files.map((file) => ({ file, tests: ownTests(file, namesIn(posix.dirname(file))) }));
  return {
    runs: all.filter((r) => r.tests.length > 0),
    untested: all.filter((r) => r.tests.length === 0).map((r) => r.file),
  };
}

/** The repo's Stryker config for one file: its own tests as the command, and a report of its own. */
export function configFor(
  base: Readonly<Record<string, unknown>>,
  file: string,
  tests: readonly string[],
): Record<string, unknown> {
  const { $schema: _schema, _comment, ...rest } = base;
  const name = file.replace("packages/gateway/src/", "").replace(/\.ts$/, "").replaceAll("/", "-");
  return {
    ...rest,
    commandRunner: { command: `bun test ${tests.join(" ")}` },
    mutate: [file],
    htmlReporter: { fileName: `reports/mutation/${name}.html` },
  };
}

/** First valid base ref among origin/main, main — else a helpful error. */
function resolveBaseRef(): string {
  for (const ref of ["origin/main", "main"]) {
    const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { encoding: "utf8" });
    if (r.status === 0) return ref;
  }
  throw new Error(
    "[mutation] Neither 'origin/main' nor 'main' is a valid git ref — run `git fetch origin main` first.",
  );
}

/** Changed gateway-src files vs the base ref (merge-base), filtered to mutable ones. */
function diffMutableFiles(): string[] {
  const baseRef = resolveBaseRef();
  const out = spawnSync("git", ["diff", "--name-only", "--diff-filter=d", `${baseRef}...HEAD`], {
    encoding: "utf8",
  });
  if (out.status !== 0) {
    const err = (out.stderr ?? "").trim();
    throw new Error(`git diff failed: ${err || `exit ${out.status}`}`);
  }
  const lines = out.stdout.split("\n").filter((l) => l.length > 0);
  return filterMutableFiles(lines);
}

/** Runs each planned file on its own; the exit code of the first run that failed, else 0. */
function runPlan(plan: MutationPlan): number {
  const base = JSON.parse(readFileSync("stryker.conf.json", "utf8")) as Record<string, unknown>;
  const dir = mkdtempSync(join(tmpdir(), "nimbus-mutation-"));
  let failed = 0;
  try {
    for (const { file, tests } of plan.runs) {
      console.log(`\n[mutation] ${file}\n  judged by: ${tests.join(", ")}`);
      const config = join(dir, "stryker.conf.json");
      writeFileSync(config, JSON.stringify(configFor(base, file, tests)));
      const res = spawnSync("bunx", ["stryker", "run", config], { stdio: "inherit" });
      if (res.signal !== null) return 1;
      failed ||= res.status ?? 1;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

function mutateDiff(): number {
  const files = diffMutableFiles();
  if (files.length === 0) {
    console.log(
      "[mutation] No changed packages/gateway/src/*.ts files vs the base ref — nothing to mutate.",
    );
    return 0; // never fall through to an unscoped whole-codebase run
  }
  const plan = planMutation(files, (dir) => readdirSync(dir));
  if (plan.untested.length > 0) {
    console.log(
      `[mutation] No test beside these files, so they are not mutated:\n  ${plan.untested.join("\n  ")}`,
    );
  }
  return runPlan(plan);
}

function main(): void {
  if (process.argv.includes("--diff")) process.exit(mutateDiff());
  const res = spawnSync("bunx", ["stryker", "run"], { stdio: "inherit" });
  process.exit(res.status ?? 1);
}

if (import.meta.main) {
  main();
}
