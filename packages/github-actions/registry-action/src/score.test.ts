/**
 * `score` over real git with a FAKE role (`runRole` injected), plus the default role runner over a
 * fake `spawn`: the argv, the minimal environment and the caps are asserted on every OS. The one
 * test that runs the REAL `__nimbus-eval` role lives in `score.real.test.ts`.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { signIndex, validatePublish } from "../../../registry-format/src/index.ts";
import * as gitTree from "./git-tree.ts";
import { scoreCandidate } from "./score.ts";
import { ROLE_TIMEOUT_MS, SCORE_RUN_BUDGET_MS } from "./score-role.ts";
import { runSign } from "./sign.ts";
import {
  makeExtension,
  pushMaintainer,
  ROOT_KEY_INPUT,
  syncMaintainer,
  write,
} from "./testing/registry-repo.ts";
import {
  BASELINE,
  okDoc,
  QUALITY,
  run,
  SUITE,
  setupScoreTests,
  sha256,
} from "./testing/score.test-helpers.ts";

setDefaultTimeout(60_000);

const fixture = setupScoreTests();
const { io, fakeRole, score, readScores, publish, echoOk } = fixture;

describe("score mode", () => {
  test("no candidates: scores.json is {} and the role never runs", async () => {
    const r = await score(echoOk);
    expect(r).toEqual({});
    expect(readScores()).toEqual({});
    expect(fixture.roleCalls).toEqual([]);
  });

  test("an evals candidate is scored from the extracted package; one without evals/ gets a baseline alone", async () => {
    const withEvals = await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    const plain = await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish two");

    const r = await score(echoOk);

    expect(r).toEqual({
      "acme/scored@1.0.0": {
        packageSha256: withEvals.pkgSha,
        quality: QUALITY,
        baseline: BASELINE,
      },
      "acme/plain@1.0.0": { packageSha256: plain.pkgSha, baseline: BASELINE },
    });
    expect(readScores()).toEqual(r);
    expect(fixture.roleCalls).toHaveLength(1);
    expect(fixture.roleCalls[0]?.gateway).toBe(fixture.gateway);
    // The extracted package: exactly what inspectPackage puts in `<work>/x`.
    expect(basename(fixture.roleCalls[0]?.dir ?? "")).toBe("x");
    expect(fixture.roleCalls[0]?.files).toEqual([
      "README.md",
      "dist/index.js",
      "evals/basic.eval.json",
      "nimbus.extension.json",
    ]);
    // The work dir is the score mode's own, and is gone afterwards.
    expect(existsSync(fixture.roleCalls[0]?.dir ?? "")).toBe(false);
    expect(fixture.summaries.join("\n")).toContain(
      "`acme/scored@1.0.0`: 50/100 (1 of 2 cases passed)",
    );
  });

  test("under the run budget every evals candidate runs with the full role timeout", async () => {
    await publish({ id: "acme/one", evals: { "basic.eval.json": SUITE } });
    await publish({ id: "acme/two", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish two");

    const r = await score(echoOk);

    expect(Object.values(r).every((e) => "quality" in e)).toBe(true);
    expect(Object.keys(r).sort()).toEqual(["acme/one@1.0.0", "acme/two@1.0.0"]);
    expect(fixture.roleCalls.map((c) => c.timeoutMs)).toEqual([ROLE_TIMEOUT_MS, ROLE_TIMEOUT_MS]);
  });

  test("hanging suites spend the run budget: later candidates get ERR_EVAL_BUDGET, unrun", async () => {
    expect(SCORE_RUN_BUDGET_MS).toBe(14 * 60_000);
    for (const id of ["acme/one", "acme/two", "acme/three"]) {
      await publish({ id, evals: { "basic.eval.json": SUITE } });
    }
    pushMaintainer(fixture.repo, "main", "publish three");
    // Each run hangs until the deadline it was given.
    const hang = fakeRole(() => {
      fixture.clock += fixture.roleCalls.at(-1)?.timeoutMs ?? 0;
      return run({ code: null, timedOut: true });
    });

    const r = await score(hang);

    // The first gets the role's own deadline; the second only what is left of the budget.
    expect(fixture.roleCalls.map((c) => c.timeoutMs)).toEqual([ROLE_TIMEOUT_MS, 2 * 60_000]);
    const codes = Object.values(r).map((e) => ("error" in e ? e.error.code : "quality"));
    expect(codes.sort()).toEqual(["ERR_EVAL_BUDGET", "ERR_EVAL_TIMEOUT", "ERR_EVAL_TIMEOUT"]);
    const spent = Object.entries(r).find(
      ([, e]) => "error" in e && e.error.code === "ERR_EVAL_BUDGET",
    );
    expect(spent?.[1]).toEqual({
      packageSha256: expect.any(String),
      error: {
        code: "ERR_EVAL_BUDGET",
        message:
          "not scored this run: earlier evals spent the score job's time budget; it is scored again on the next sign run (a push to the default branch or a workflow_dispatch)",
      },
    });
    const messages = Object.values(r).map((e) => ("error" in e ? e.error.message : ""));
    // The budget, not the suite, set the second deadline: the message says so.
    expect(messages).toContain(
      "the eval did not finish within 2 minutes (the score job's remaining time budget; the cap is 12 minutes)",
    );
    // The role's own cap names no budget.
    expect(messages).toContain("the eval did not finish within 12 minutes");
    expect(readScores()).toEqual(r);
  });

  test("failed versions are listed with the remedy, in the summary and the warning", async () => {
    await publish({ id: "acme/bad", evals: { "basic.eval.json": SUITE } });
    await publish({ id: "acme/good", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish two");
    await score(
      fakeRole((ref) =>
        ref === "acme/bad@1.0.0"
          ? run({ code: 1, stderrTail: "boom" })
          : run({ stdout: okDoc("acme/good", "1.0.0") }),
      ),
    );
    const remedy =
      "A version whose eval failed is not signed, so it is scored again on every sign run (a push to the default branch or a workflow_dispatch) until it scores or its directory is removed from the default branch; meanwhile each attempt spends time budget that later versions need.";
    const summary = fixture.summaries.join("\n");
    // Exactly the failed version is listed, followed by the remedy.
    expect(summary).toContain(`**Not signed** (no score):\n\n- \`acme/bad@1.0.0\`\n\n${remedy}`);
    expect(fixture.warnings).toHaveLength(1);
    expect(fixture.warnings[0]).toContain("eval of acme/bad@1.0.0 failed (ERR_EVAL_ROLE_FAILED)");
    expect(fixture.warnings[0]).toContain(remedy);
  });

  test("a long role error leaves the remedy whole in the warning", async () => {
    await publish({ id: "acme/bad", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    await score(
      fakeRole(() =>
        run({
          stdout: `${JSON.stringify({ ok: false, error: { code: "ERR_EVAL_SUITE_INVALID", message: "m".repeat(2000) } })}\n`,
        }),
      ),
    );
    expect(fixture.warnings.some((w) => w.endsWith("time budget that later versions need."))).toBe(
      true,
    );
  });

  test("with no failed version the summary carries no remedy", async () => {
    await publish({ id: "acme/good", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    await score(echoOk);
    expect(fixture.summaries.join("\n")).not.toContain("Not signed");
    expect(fixture.warnings).toEqual([]);
  });

  test("a budget with under a minute left runs nothing more", async () => {
    await publish({ id: "acme/one", evals: { "basic.eval.json": SUITE } });
    await publish({ id: "acme/two", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish two");
    // The first run returns with 59 s of the budget left.
    const slow = fakeRole((ref) => {
      fixture.clock += SCORE_RUN_BUDGET_MS - 59_000;
      const [id = "", version = ""] = ref.split("@");
      return run({ stdout: okDoc(id, version) });
    });

    const r = await score(slow);

    expect(fixture.roleCalls).toHaveLength(1);
    const codes = Object.values(r).map((e) => ("error" in e ? e.error.code : "quality"));
    expect(codes.sort()).toEqual(["ERR_EVAL_BUDGET", "quality"]);
  });

  test("the quality written is exactly the report minus results", async () => {
    await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    await score(echoOk);
    const entry = (readScores() as Record<string, { quality: Record<string, unknown> }>)[
      "acme/scored@1.0.0"
    ];
    expect(Object.keys(entry?.quality ?? {}).sort()).toEqual([
      "cases",
      "passed",
      "rubrics",
      "score",
      "scorer",
    ]);
  });

  test("already-signed versions are not scored again", async () => {
    await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish");
    await runSign(
      { workspace: fixture.repo.workspace, rootKey: ROOT_KEY_INPUT },
      {
        validate: validatePublish,
        sign: signIndex,
        git: gitTree,
        io,
        tmpdir: () => fixture.scratch,
      },
    );
    // A later evals version of another extension is the only candidate left.
    await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish more");
    const r = await score(echoOk);
    expect(Object.keys(r)).toEqual(["acme/scored@1.0.0"]);
    expect(fixture.roleCalls).toHaveLength(1);
  });

  test("a changed signed version refuses the run as score, not sign, and writes nothing", async () => {
    await publish({ id: "acme/plain" });
    pushMaintainer(fixture.repo, "main", "publish");
    await runSign(
      { workspace: fixture.repo.workspace, rootKey: ROOT_KEY_INPUT },
      {
        validate: validatePublish,
        sign: signIndex,
        git: gitTree,
        io,
        tmpdir: () => fixture.scratch,
      },
    );
    syncMaintainer(fixture.repo, "main");
    write(fixture.repo.maintainer, "extensions/acme/plain/1.0.0/package.tgz", "tampered");
    pushMaintainer(fixture.repo, "main", "tamper");
    const err = await score(echoOk).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toStartWith("refusing to score: already-signed versions changed");
    expect(err?.message).toContain("extensions/acme/plain/1.0.0/package.tgz differs");
    expect(existsSync(fixture.out)).toBe(false);
  });

  test("scoreCandidate never throws when removing its directory fails", async () => {
    const ext = await makeExtension(fixture.scratch, {
      id: "acme/scored",
      evals: { "basic.eval.json": SUITE },
    });
    const removed: string[] = [];
    const entry = await scoreCandidate(
      {
        verdict: { id: ext.id, version: ext.version, packageSha256: sha256(ext.pkg) },
        packageBytes: ext.pkg,
      },
      { gateway: fixture.gateway, work: fixture.scratch },
      echoOk,
      () => {},
      (p) => {
        removed.push(p);
        throw new Error("EBUSY: resource busy");
      },
    );
    expect(entry).toEqual({ packageSha256: sha256(ext.pkg), quality: QUALITY });
    expect(removed).toHaveLength(1);
    expect(dirname(removed[0] ?? "")).toBe(fixture.scratch);
  });

  test("a relative nimbus-gateway path fails the mode and writes nothing", async () => {
    await expect(score(echoOk, "nimbus-gateway")).rejects.toThrow(
      'input "nimbus-gateway" must be an absolute path',
    );
    expect(existsSync(fixture.out)).toBe(false);
  });

  test("a missing nimbus-gateway file fails the mode and writes nothing", async () => {
    await expect(score(echoOk, join(fixture.tmp, "absent"))).rejects.toThrow(
      'input "nimbus-gateway" must be an absolute path to an existing file',
    );
    expect(existsSync(fixture.out)).toBe(false);
  });
});
