// Fakes for `trivy-runner.test*.ts`: the iac-cost fake sandbox (children the test drives), an
// in-memory ledger, a temp-dir layout, and child behaviours that write what real Trivy writes.
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTrivyConfig, type NimbusTrivyToml } from "../../config/trivy-toml.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";
import type { SpawnCall } from "./iac-cost-runner.test-helpers.ts";
import type { TrivyRunnerDeps } from "./trivy-runner.ts";

export { type FakeSandbox, fakeSandbox, type SpawnCall } from "./iac-cost-runner.test-helpers.ts";

export const NOW = Date.parse("2026-12-14T12:00:00Z");
export const DAY = 24 * 60 * 60 * 1000;

/** Writes `<dir>/metadata.json` + `<dir>/trivy.db` (the db's text tells two databases apart). */
export function writeDb(dir: string, nextUpdate: number | string, tag = "db"): void {
  mkdirSync(dir, { recursive: true });
  const next = typeof nextUpdate === "number" ? new Date(nextUpdate).toISOString() : nextUpdate;
  writeFileSync(join(dir, "metadata.json"), JSON.stringify({ Version: 2, NextUpdate: next }));
  writeFileSync(join(dir, "trivy.db"), tag);
}

/** The value after `flag` in a child's argv. */
export function argAfter(call: SpawnCall, flag: string): string {
  const i = call.args.indexOf(flag);
  if (i < 0) throw new Error(`no ${flag} in ${call.args.join(" ")}`);
  return call.args[i + 1] as string;
}

/** A download child that writes a fresh database into its `--cache-dir`, then exits 0. */
export function downloadWrites(tag = "new", extra?: (cacheDir: string) => void) {
  return (call: SpawnCall): void => {
    const cacheDir = argAfter(call, "--cache-dir");
    writeDb(join(cacheDir, "db"), NOW + DAY, tag);
    extra?.(cacheDir);
    call.child.finish(0);
  };
}

/** A scan child that writes `report` (a string, written as given) to `--output`, then exits 0. */
export function scanWrites(report: string) {
  return (call: SpawnCall): void => {
    writeFileSync(argAfter(call, "--output"), report);
    call.child.finish(0);
  };
}

export interface Ledger {
  readonly method: string;
  readonly source_id: string;
  readonly source_type: string;
  readonly destination: string;
}

export interface TrivyHarness {
  readonly root: string;
  readonly runRoot: string;
  readonly cacheRoot: string;
  readonly repo: string;
  readonly bin: string;
  readonly db: Database;
  config: NimbusTrivyToml;
  deps(sandbox: SandboxRunner, over?: Partial<TrivyRunnerDeps>): TrivyRunnerDeps;
  rows(): Ledger[];
  cleanup(): void;
}

export function trivyHarness(): TrivyHarness {
  const root = mkdtempSync(join(tmpdir(), "nimbus-trivy-run-"));
  const sandboxDir = join(root, "sandbox");
  mkdirSync(sandboxDir);
  const repo = join(root, "repo");
  mkdirSync(repo);
  ensureFullSqlite();
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 71);
  const bin = join(root, "opt", "trivy");
  const h: TrivyHarness = {
    root,
    runRoot: join(root, "trivy-runs"),
    cacheRoot: join(root, "trivy-cache"),
    repo,
    bin,
    db,
    config: { ...defaultTrivyConfig(), enabled: true },
    deps: (sandbox, over = {}) => ({
      db,
      sandbox,
      paths: { sandboxDir },
      config: () => h.config,
      platform: "linux",
      resolveBinary: () => bin,
      now: () => NOW,
      freeBytes: () => 100 * 1024 * 1024 * 1024,
      ...over,
    }),
    rows: () =>
      db
        .query("SELECT method, source_id, source_type, destination FROM egress_ledger ORDER BY id")
        .all() as Ledger[],
    cleanup: () => {
      try {
        db.close();
      } catch {
        // already closed by a test
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
  return h;
}
