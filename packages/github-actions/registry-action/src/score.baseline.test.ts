import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { validatePublish } from "../../../registry-format/src/index.ts";
import {
  runScore,
  type ScoreDeps,
  type ScoresFile,
  scoreVersion,
  writeFileAtomic,
} from "./score.ts";
import { BASELINE_MIN_RUN_MS, BASELINE_ROLE_TIMEOUT_MS } from "./score-baseline.ts";
import { type RoleRun, SCORE_MIN_RUN_MS, SCORE_RUN_BUDGET_MS } from "./score-role.ts";
import { pushMaintainer } from "./testing/registry-repo.ts";
import {
  BASELINE,
  baselineDoc,
  QUALITY,
  run,
  SUITE,
  setupScoreTests,
} from "./testing/score.test-helpers.ts";

setDefaultTimeout(60_000);

const fixture = setupScoreTests();
const { io, fakeBaseline, baselineOk, deps, score, readScores, publish, echoOk } = fixture;

/** A gateway older than `--baseline`: the role exits 2 on the flag it does not know. */
const oldGateway = fakeBaseline(() =>
  run({
    code: 2,
    stderrTail: "usage: __nimbus-eval --package <absolute dir> [--suite <file>] [--json]\n",
  }),
);

/** `score` with the clock moved so that exactly `left` ms of the run budget remain once candidates are reached. */
function scoreWithBudgetLeft(
  left: number,
  runRole: ScoreDeps["runRole"],
  runBaseline: ScoreDeps["runBaseline"] = baselineOk,
): Promise<ScoresFile> {
  return runScore(
    { workspace: fixture.repo.workspace, gateway: fixture.gateway, out: fixture.out },
    {
      ...deps(runRole, runBaseline),
      validate: (...a) => {
        fixture.clock += SCORE_RUN_BUDGET_MS - left;
        return validatePublish(...a);
      },
    },
  );
}

describe("score mode: the baseline", () => {
  test("a package without a suite gets {packageSha256, baseline}, and the suite role never runs", async () => {
    const p = await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await score(echoOk);
    expect(r).toEqual({ "acme/plain@1.0.0": { packageSha256: p.pkgSha, baseline: BASELINE } });
    expect(readScores()).toEqual(r);
    expect(fixture.roleCalls).toEqual([]);
    expect(fixture.baselineCalls).toHaveLength(1);
    expect(basename(fixture.baselineCalls[0]?.dir ?? "")).toBe("x");
    expect(fixture.baselineCalls[0]?.timeoutMs).toBe(BASELINE_ROLE_TIMEOUT_MS);
  });

  test("a package with a suite gets both, and the baseline runs before the suite", async () => {
    const p = await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await score(echoOk);
    expect(r).toEqual({
      "acme/scored@1.0.0": { packageSha256: p.pkgSha, quality: QUALITY, baseline: BASELINE },
    });
    expect(fixture.order).toEqual(["baseline acme/scored@1.0.0", "suite acme/scored@1.0.0"]);
  });

  test("a gateway older than --baseline: a suite package keeps its quality, a plain one has no entry, a warning names each, the run stays green", async () => {
    const s = await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish two");
    const r = await score(echoOk, fixture.gateway, oldGateway);
    expect(r).toEqual({ "acme/scored@1.0.0": { packageSha256: s.pkgSha, quality: QUALITY } });
    expect(fixture.warnings).toHaveLength(2);
    expect(
      fixture.warnings.some((w) => w.includes("acme/plain@1.0.0") && w.includes("exited 2")),
    ).toBe(true);
    expect(fixture.warnings.some((w) => w.includes("acme/scored@1.0.0"))).toBe(true);
    expect(JSON.stringify(readScores())).not.toContain("usage:");
  });

  test("the role's stderr reaches a warning as one clipped line, and never scores.json", async () => {
    await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish");
    const noisy = fakeBaseline(() =>
      run({ code: 1, stderrTail: `boom\n::error::injected\n${"x".repeat(5000)}` }),
    );
    const r = await score(echoOk, fixture.gateway, noisy);
    expect(r).toEqual({});
    expect(fixture.warnings).toHaveLength(1);
    expect(fixture.warnings[0]).not.toMatch(/[\r\n]/);
    expect((fixture.warnings[0] ?? "").length).toBeLessThan(1400);
    expect(JSON.stringify(readScores())).not.toContain("injected");
  });

  test("a starter pack calls neither runner and has no entry", async () => {
    await publish({ id: "acme/pack", starterPack: true });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await score(echoOk);
    expect(r).toEqual({});
    expect(fixture.order).toEqual([]);
    expect(fixture.warnings).toEqual([]);
  });

  test("under BASELINE_MIN_RUN_MS left no baseline starts: a plain package has no entry and a warning", async () => {
    await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await scoreWithBudgetLeft(BASELINE_MIN_RUN_MS - 1, echoOk);
    expect(r).toEqual({});
    expect(fixture.order).toEqual([]);
    expect(fixture.warnings).toHaveLength(1);
    expect(fixture.warnings[0]).toContain("acme/plain@1.0.0");
  });

  test("a suite package with SCORE_MIN_RUN_MS or more left still runs its suite, with no baseline", async () => {
    const p = await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await scoreWithBudgetLeft(SCORE_MIN_RUN_MS, echoOk);
    expect(r).toEqual({ "acme/scored@1.0.0": { packageSha256: p.pkgSha, quality: QUALITY } });
    expect(fixture.order).toEqual(["suite acme/scored@1.0.0"]);
  });

  test("under SCORE_MIN_RUN_MS a suite package keeps ERR_EVAL_BUDGET", async () => {
    await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await scoreWithBudgetLeft(SCORE_MIN_RUN_MS - 1, echoOk);
    const e = r["acme/scored@1.0.0"];
    expect(e !== undefined && "error" in e ? e.error.code : "").toBe("ERR_EVAL_BUDGET");
    expect(fixture.order).toEqual([]);
  });

  test("the baseline's deadline is the shorter of its own and what is left", async () => {
    await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish");
    await scoreWithBudgetLeft(150_000, echoOk);
    expect(fixture.baselineCalls[0]?.timeoutMs).toBe(150_000);
  });

  test("a failed baseline is written, annotated, and the candidate still binds the next one", async () => {
    await publish({ id: "acme/x", version: "1.0.0" });
    const next = await publish({ id: "acme/x", version: "1.1.0" });
    pushMaintainer(fixture.repo, "main", "publish two");
    const failedDoc = baselineDoc("acme/x", "1.0.0", {
      scorer: 1,
      passed: false,
      tools: 0,
      failure: "no-listing",
    });
    const r = await score(
      echoOk,
      fixture.gateway,
      fakeBaseline((ref) =>
        ref === "acme/x@1.0.0"
          ? run({ stdout: failedDoc })
          : run({ stdout: baselineDoc("acme/x", "1.1.0") }),
      ),
    );
    expect(r["acme/x@1.0.0"]).toMatchObject({
      baseline: { scorer: 1, passed: false, tools: 0, failure: "no-listing" },
    });
    // 1.1.0 is validated against the signed index plus 1.0.0 (same publisher key), so it is scored too.
    expect(r["acme/x@1.1.0"]).toEqual({ packageSha256: next.pkgSha, baseline: BASELINE });
    expect(
      fixture.warnings.some((w) => w.includes("acme/x@1.0.0") && w.includes("no-listing")),
    ).toBe(true);
  });

  test("the summary states the baseline as a fact per version, never as a verdict", async () => {
    await publish({ id: "acme/a-plain" });
    await publish({ id: "acme/b-broken" });
    await publish({ id: "acme/c-scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish three");
    await score(
      echoOk,
      fixture.gateway,
      fakeBaseline((ref) => {
        const [id = "", version = ""] = ref.split("@");
        return ref.startsWith("acme/b-")
          ? run({
              stdout: baselineDoc(id, version, {
                scorer: 1,
                passed: false,
                tools: 2,
                failure: "invalid-tool",
              }),
            })
          : run({ stdout: baselineDoc(id, version) });
      }),
    );
    const summary = fixture.summaries.join("\n");
    expect(summary).toContain("- `acme/a-plain@1.0.0`: baseline: starts and lists 3 valid tools");
    expect(summary).toContain("- `acme/b-broken@1.0.0`: baseline: failed with `invalid-tool`");
    expect(summary).toContain(
      "- `acme/c-scored@1.0.0`: 50/100 (1 of 2 cases passed); baseline: starts and lists 3 valid tools",
    );
    expect(summary).not.toContain("Not signed");
    expect(summary).not.toMatch(/\b(works|passed all|safe)\b/i);
  });

  test("a version that ends with no entry is listed with why; no claim of no version", async () => {
    await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish a plain version");
    const r = await score(
      echoOk,
      fixture.gateway,
      fakeBaseline(() => run({ code: 2, stderrTail: "usage: __nimbus-eval\n" })),
    );
    expect(r).toEqual({});
    const summary = fixture.summaries.join("\n");
    expect(summary).not.toContain("No unsigned version to score.");
    expect(summary).toContain("**No entry recorded:**");
    expect(summary).toContain("- `acme/plain@1.0.0`: no baseline check (`ERR_EVAL_ROLE_FAILED`)");
    expect(fixture.warnings.join("\n")).toContain("it is signed without a baseline");
  });

  test("a suite result with no baseline says why beside the score", async () => {
    await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish a scored version");
    await score(
      echoOk,
      fixture.gateway,
      fakeBaseline(() => run({ code: 2 })),
    );
    expect(fixture.summaries.join("\n")).toContain(
      "- `acme/scored@1.0.0`: 50/100 (1 of 2 cases passed); no baseline check (`ERR_EVAL_ROLE_FAILED`)",
    );
  });

  test("a no-listing baseline prints the sandbox line; another failure does not", async () => {
    const notice = "Check the job's sandbox setup before trusting it";
    await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish a plain version");
    const failing = (failure: string) =>
      fakeBaseline((ref) => {
        const [id = "", version = ""] = ref.split("@");
        return run({
          stdout: baselineDoc(id, version, { scorer: 1, passed: false, tools: 0, failure }),
        });
      });
    await score(echoOk, fixture.gateway, failing("no-listing"));
    expect(fixture.summaries.join("\n")).toContain(notice);
    expect(fixture.summaries.join("\n")).toContain("the result is signed into the version");
    fixture.summaries = [];
    await score(echoOk, fixture.gateway, failing("invalid-tool"));
    expect(fixture.summaries.join("\n")).not.toContain(notice);
  });

  test("scores.json stays {} and the summary says so when nothing was recorded", async () => {
    const r = await score(echoOk);
    expect(r).toEqual({});
    expect(readScores()).toEqual({});
    expect(fixture.summaries.join("\n")).toContain("No unsigned version to score.");
  });
});

describe("scoreVersion", () => {
  test("a starter pack is nothing to record", async () => {
    const calls: string[] = [];
    const never: RoleRun = run();
    const e = await scoreVersion(
      {
        verdict: {
          id: "acme/pack",
          version: "1.0.0",
          packageSha256: "a".repeat(64),
          hasEvals: false,
          starterPack: true,
        },
        packageBytes: new Uint8Array(),
      },
      { gateway: fixture.gateway, work: fixture.scratch },
      {
        runRole: async () => {
          calls.push("suite");
          return never;
        },
        runBaseline: async () => {
          calls.push("baseline");
          return never;
        },
        now: () => fixture.clock,
        io,
      },
    );
    expect(e).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("writeFileAtomic", () => {
  test("writes a temp sibling, then renames it over the target", () => {
    const target = join(fixture.tmp, "scores.json");
    const calls: string[] = [];
    let tempPath = "";
    writeFileAtomic(target, "{}\n", {
      writeFileSync: (p, data, opts) => {
        calls.push("write");
        tempPath = String(p);
        expect(opts).toEqual({ flag: "wx" });
        writeFileSync(p, data, opts);
      },
      renameSync: (from, to) => {
        calls.push("rename");
        expect(String(from)).toBe(tempPath);
        expect(String(to)).toBe(target);
        expect(existsSync(target)).toBe(false);
        writeFileSync(String(to), readFileSync(String(from)));
        rmSync(String(from));
      },
    });
    expect(calls).toEqual(["write", "rename"]);
    expect(dirname(tempPath)).toBe(dirname(target));
    expect(basename(tempPath)).not.toBe(basename(target));
    expect(readFileSync(target, "utf8")).toBe("{}\n");
  });

  test("a failed rename leaves no temp file behind", () => {
    const target = join(fixture.tmp, "scores.json");
    expect(() =>
      writeFileAtomic(target, "{}\n", {
        writeFileSync,
        renameSync: () => {
          throw new Error("rename failed");
        },
      }),
    ).toThrow("rename failed");
    expect(readdirSync(fixture.tmp).filter((n) => n.startsWith("scores.json"))).toEqual([]);
  });
});
