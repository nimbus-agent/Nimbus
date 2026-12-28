import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import type {
  IacGrants,
  IacPathDeps,
} from "../../../src/connectors/connector-writes/iac-grants.ts";
import { IacRunner, iacRootFor } from "../../../src/connectors/lazy-mesh/iac-runner.ts";
import { createSandboxRunner } from "../../../src/platform/sandbox/sandbox-runner.ts";
import { createMockVault } from "../../../src/vault/mock.ts";

/**
 * A Terraform apply that outlives its budget, through the REAL runner, sandbox and connector, with a
 * shell script in place of `terraform`. A hard kill in the middle of an apply can leave a partly
 * written state and a lock behind, so an overrunning one gets a grace to finish in.
 *
 * POSIX only: the stand-in is a shell script, and a sandboxed Bun connector cannot start from a dev
 * tree on Windows. The budget's timer is fired by hand once the apply is under way, so nothing here
 * depends on how fast the machine is.
 */

const POSIX = process.platform !== "win32";
const missing = POSIX
  ? (await createSandboxRunner()).canConfine({
      id: "iac-overrun-probe",
      permissions: { network: [], filesystem: { read: [], write: [] } },
    })
  : "the stand-in terraform is a shell script";
/** On CI a missing prerequisite fails instead of skipping: the two look the same in a summary. */
const RUN = POSIX && (missing === null || process.env["CI"] === "true");

const root = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-iac-overrun-")));
const work = join(root, "work");
const bin = join(root, "bin");
const terraform = join(bin, "terraform");
const paths = {
  sandboxDir: join(root, "cache", "sandbox"),
  configDir: join(root, "config"),
  dataDir: join(root, "data"),
};
const PLAN = "a saved plan";
const planDir = join(iacRootFor(paths), "approved", "a".repeat(32), "b".repeat(32));
const planFile = join(planDir, "plan.tfplan");
const applyInput = {
  workingDirectory: work,
  planFile,
  planSha256: createHash("sha256").update(PLAN).digest("hex"),
};
const oldPath = process.env["PATH"];

afterAll(() => {
  process.env["PATH"] = oldPath;
  rmSync(root, { recursive: true, force: true });
});

const grants: IacGrants = { workdirs: [work], clouds: [], regions: [], net: [] };
const pathDeps: IacPathDeps = {
  platform: process.platform,
  realpath: (p) => realpathSync.native(p),
  isDirectory: (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  homeDir: homedir(),
  tmpDir: tmpdir(),
  protectedRoots: [],
  gitScan: () => "clean",
};

/** `apply` says it began, works until the file `go` is there (30 s at most), then says it ended. */
const STAND_IN = `#!/bin/sh
dir="\${1#-chdir=}"
[ "$2" = apply ] || exit 1
echo began > "$dir/began"
i=0
while [ ! -e "$dir/go" ] && [ "$i" -lt 300 ]; do sleep 0.1; i=$((i + 1)); done
echo ended > "$dir/ended"
`;

/** A budget no other timer has, so its timer is told by its length. */
const BUDGET_MS = 987_654;

async function until(condition: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await condition()) return true;
    await Bun.sleep(50);
  }
  return condition();
}

/** Starts an apply, waits until the stand-in works, and hands back the end of its budget. */
async function startApply(graceMs: number) {
  const runner = new IacRunner({
    paths,
    vault: createMockVault(),
    platform: process.platform,
    grants: () => grants,
    pathDeps,
    // A dev tree runs the connector as `bun <source>`; a sandboxed child needs to read the source.
    extraReadPaths: [resolve(import.meta.dir, "../../../../..")],
    resolveBinary: (name) => (name === "terraform" ? terraform : undefined),
    timeoutsMs: { iac_terraform_apply: BUDGET_MS },
    escalateAfterMs: graceMs,
  });
  const free = async (): Promise<boolean> => {
    const again = await runner.preflight("iac_terraform_apply", { workingDirectory: work });
    if (again.ok) again.release();
    return again.ok;
  };
  const run = await runner.preflight("iac_terraform_apply", { workingDirectory: work });
  if (!run.ok) throw new Error(run.reason);
  // Only now: a runner's first preflight clears what an earlier gateway left approved.
  mkdirSync(planDir, { recursive: true });
  writeFileSync(planFile, PLAN);
  const realSetTimeout = globalThis.setTimeout;
  const budget: { end?: () => void } = {};
  // Restored when the test is over (`afterEach`), not before: the runner holds on to the function it
  // was given here, and a restored spy does nothing at all.
  spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms === BUDGET_MS) budget.end = fn;
    return realSetTimeout(fn, ms, ...rest);
  }) as typeof setTimeout);
  const applied = runner.execute("iac_terraform_apply", applyInput).then(
    (value) => ({ value }),
    (error: unknown) => ({ error: String(error) }),
  );
  const began = await until(() => existsSync(join(work, "began")), 60_000);
  if (!began) throw new Error(`the apply did not start: ${JSON.stringify(await applied)}`);
  if (budget.end === undefined) throw new Error("the runner set no budget timer");
  return { run, applied, free, endBudget: budget.end };
}

describe.skipIf(!RUN)("an apply that outlives its budget", () => {
  beforeEach(() => {
    rmSync(work, { recursive: true, force: true });
    for (const dir of [work, bin]) mkdirSync(dir, { recursive: true });
    writeFileSync(terraform, STAND_IN, { mode: 0o755 });
    process.env["PATH"] = `${bin}${delimiter}${oldPath ?? ""}`;
  });
  afterEach(() => {
    mock.restore();
  });

  it("the sandbox can start here", () => {
    expect(missing).toBeNull();
  });

  it("is reported at once and may still finish inside its grace, holding the directory until then", async () => {
    const a = await startApply(60_000);
    a.endBudget();
    expect(await a.applied).toEqual({
      error: expect.stringContaining("the infrastructure may be partly changed"),
    });
    a.run.release();
    expect(await a.free()).toBe(false);
    // Long enough for a stop that was sent anyway to arrive.
    await Bun.sleep(1_000);
    writeFileSync(join(work, "go"), "");
    expect(await until(a.free, 20_000)).toBe(true);
    expect(readdirSync(work).sort()).toEqual(["began", "ended", "go"]);
  }, 120_000);

  it("is ended when the grace is over", async () => {
    const a = await startApply(500);
    a.endBudget();
    expect(await a.applied).toEqual({ error: expect.stringContaining("may be partly changed") });
    a.run.release();
    expect(await until(a.free, 20_000)).toBe(true);
    writeFileSync(join(work, "go"), "");
    await Bun.sleep(1_000);
    expect(readdirSync(work).sort()).toEqual(["began", "go"]);
  }, 120_000);
});
