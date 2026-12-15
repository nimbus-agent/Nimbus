// Fakes for `iac-cost-runner.test*.ts`: a sandbox runner whose children the test drives, a vault,
// and a temp-dir layout. No real process is spawned.
import { Database } from "bun:sqlite";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { SandboxPolicy } from "../../platform/sandbox/sandbox-policy.ts";
import type { SandboxRunner, SandboxSpawnOptions } from "../../platform/sandbox/sandbox-runner.ts";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";
import type { IacCostRunnerDeps } from "./iac-cost-runner.ts";

export class FakeChild extends EventEmitter {
  /** What the runner wrote to the child; a test reads it back once the stream has ended. */
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: string[] = [];
  /** Called on each kill; a test makes the child exit here. */
  onKill: ((signal: string) => void) | undefined;
  kill(signal: string): boolean {
    this.signals.push(signal);
    this.onKill?.(signal);
    return true;
  }
  /** Writes `out` to stdout, ends both streams, then emits `close`. */
  finish(code: number | null, out = "", err = ""): void {
    if (out !== "") this.stdout.write(out);
    if (err !== "") this.stderr.write(err);
    this.stdout.end();
    this.stderr.end();
    setTimeout(() => this.emit("close", code, null), 1);
  }
}

export interface SpawnCall {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly opts: SandboxSpawnOptions;
  readonly child: FakeChild;
}

export interface FakeSandbox extends SandboxRunner {
  readonly calls: SpawnCall[];
  readonly confineCalls: SandboxPolicy[];
}

export function fakeSandbox(
  behave: (call: SpawnCall) => void,
  opts: { confine?: string | null; platform?: "linux" | "darwin" | "win32" } = {},
): FakeSandbox {
  const calls: SpawnCall[] = [];
  const confineCalls: SandboxPolicy[] = [];
  return {
    platform: opts.platform ?? "linux",
    calls,
    confineCalls,
    spawn: (cmd, args, o) => {
      const child = new FakeChild();
      const call = { cmd, args, opts: o, child };
      calls.push(call);
      setTimeout(() => behave(call), 1);
      return child as unknown as ChildProcess;
    },
    isFullyActive: () => true,
    degradedReason: () => null,
    canConfine(policy) {
      confineCalls.push(policy);
      return opts.confine ?? null;
    },
  };
}

export const KEY = "ico-abcdefghijklmnopqrstuvwxyz012345";

export const GOOD_OUTPUT = JSON.stringify({
  version: "0.2",
  currency: "USD",
  totalMonthlyCost: "12",
  pastTotalMonthlyCost: null,
  diffTotalMonthlyCost: null,
  summary: { totalUnsupportedResources: 0 },
});

export const PLAN = JSON.stringify({
  format_version: "1.2",
  variables: { pw: { value: "hunter2" } },
  resource_changes: [
    {
      address: "aws_instance.a",
      type: "aws_instance",
      change: { actions: ["create"], after: { instance_type: "t3.micro" } },
    },
  ],
});

export interface Harness {
  readonly root: string;
  readonly runRoot: string;
  readonly db: Database;
  deps(sandbox: SandboxRunner, over?: Partial<IacCostRunnerDeps>): IacCostRunnerDeps;
  egressRows(): number;
  cleanup(): void;
}

export function harness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "nimbus-iac-cost-"));
  const sandboxDir = join(root, "sandbox");
  mkdirSync(sandboxDir);
  ensureFullSqlite();
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 71);
  return {
    root,
    runRoot: join(root, "iac-cost-runs"),
    db,
    deps: (sandbox, over = {}) => ({
      db,
      vault: { get: async (k: string) => (k === "infracost.api_key" ? KEY : null) },
      sandbox,
      paths: {
        sandboxDir,
        dataDir: join(root, "data"),
        configDir: join(root, "config"),
        extensionsDir: join(root, "ext"),
        tempDir: join(root, "tmp"),
      },
      platform: "linux",
      resolveBinary: () => join(root, "opt", "infracost", "infracost"),
      ...over,
    }),
    egressRows: () =>
      (db.query("SELECT COUNT(*) AS n FROM egress_ledger").get() as { n: number }).n,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // already closed by a test
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
