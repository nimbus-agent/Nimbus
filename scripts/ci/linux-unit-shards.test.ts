/**
 * The Linux unit + coverage run is split across `_test-suite.yml`'s `unit-shards` job (the gateway
 * suite as `--shard=1/N … N/N`, plus a `rest` part), and `unit-coverage` merges the parts' maps.
 * Two silent failure modes are held shut here:
 *
 * - a gap in the shard set (`1/3` and `2/3` with no `3/3`) drops a third of the gateway files from
 *   the coverage run AND from the PR gate, with every check green, because each part's command
 *   still names the whole package;
 * - the merge step names the parts it expects, so a part added to the matrix without being added
 *   there would be tested but never counted, and one removed would fail every run.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const TEST_SUITE_YML = join(REPO_ROOT, ".github", "workflows", "_test-suite.yml");

type Part = { readonly part?: unknown; readonly shard?: unknown; readonly id?: unknown };
type Step = { readonly name?: unknown; readonly run?: unknown; readonly env?: unknown };
type Job = {
  readonly if?: unknown;
  readonly needs?: unknown;
  readonly strategy?: { readonly matrix?: { readonly include?: readonly Part[] } };
  readonly steps?: readonly Step[];
};

const workflow = loadYaml(readFileSync(TEST_SUITE_YML, "utf8")) as { jobs?: Record<string, Job> };
const shardsJob = workflow.jobs?.["unit-shards"];
const gateJob = workflow.jobs?.["unit-coverage"];
const parts = shardsJob?.strategy?.matrix?.include ?? [];

function stepNamed(job: Job | undefined, prefix: string): Step | undefined {
  return (job?.steps ?? []).find((s) => typeof s.name === "string" && s.name.startsWith(prefix));
}

describe("the Linux unit shards", () => {
  test("the gateway parts are exactly 1/N … N/N", () => {
    const shards = parts.filter((p) => p.part === "gateway").map((p) => String(p.shard));
    expect(shards.length).toBeGreaterThan(1);
    const expected = shards.map((_, i) => `${i + 1}/${shards.length}`);
    expect([...shards].sort()).toEqual(expected.sort());
  });

  test("there is exactly one rest part, unsharded", () => {
    const rest = parts.filter((p) => p.part === "rest");
    expect(rest).toHaveLength(1);
    expect(rest[0]?.shard).toBe("");
  });

  test("the test step passes the matrix shard to the gateway run", () => {
    const run = String(stepNamed(shardsJob, "Unit tests (with coverage)")?.run ?? "");
    expect(run).toMatch(/run_pkg packages\/gateway "--shard=\$\{SHARD\}"/);
    expect(JSON.stringify(stepNamed(shardsJob, "Unit tests (with coverage)")?.env)).toContain(
      "matrix.shard",
    );
    // The process shape the coverage run has always had: instrumented, one global per worker.
    expect(run).toContain("--no-isolate");
    expect(run).toContain("istanbul-register.ts");
  });

  test("the merge step expects exactly the matrix's parts", () => {
    const run = String(stepNamed(gateJob, "Merge the parts")?.run ?? "");
    const loop = /for id in ([^;]+); do/.exec(run)?.[1]?.trim().split(/\s+/) ?? [];
    const ids = parts.map((p) => String(p.id));
    expect([...loop].sort()).toEqual([...ids].sort());
    for (const id of ids) expect(run).toContain(`"\${parts}"/${id}.json`);
  });

  test("the gate job waits for the parts and runs only when all of them passed on Linux", () => {
    expect(gateJob?.needs).toBe("unit-shards");
    const cond = String(gateJob?.if ?? "");
    expect(cond).toContain("needs.unit-shards.result == 'success'");
    // Off Linux the parts are skipped and the gate job runs the suite itself.
    expect(cond).toContain(
      "needs.unit-shards.result == 'skipped' && !startsWith(inputs.runner, 'ubuntu')",
    );
    expect(String(shardsJob?.if ?? "")).toContain("startsWith(inputs.runner, 'ubuntu')");
  });
});
