import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { OTHER_SEED, pushMaintainer } from "./testing/registry-repo.ts";
import {
  BASELINE,
  okDoc,
  QUALITY,
  REPORT,
  run,
  SUITE,
  setupScoreTests,
} from "./testing/score.test-helpers.ts";

setDefaultTimeout(60_000);

const fixture = setupScoreTests();
const { fakeRole, score, readScores, publish, echoOk } = fixture;

describe("score mode", () => {
  test("the role's ok:false document is an error entry", async () => {
    const p = await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await score(
      fakeRole(() =>
        run({
          stdout: `${JSON.stringify({ ok: false, error: { code: "ERR_EVAL_SUITE_INVALID", message: "bad suite" } })}\n`,
        }),
      ),
    );
    expect(r).toEqual({
      "acme/scored@1.0.0": {
        packageSha256: p.pkgSha,
        baseline: BASELINE,
        error: { code: "ERR_EVAL_SUITE_INVALID", message: "bad suite" },
      },
    });
    expect(fixture.warnings.join("\n")).toContain("acme/scored@1.0.0");
  });

  test.each([
    ["a timeout", run({ code: null, timedOut: true }), "ERR_EVAL_TIMEOUT"],
    ["an stdout overflow", run({ code: null, overflow: true }), "ERR_EVAL_OUTPUT_TOO_LARGE"],
    ["garbage", run({ stdout: "not json\n" }), "ERR_EVAL_BAD_OUTPUT"],
    [
      "two documents",
      run({ stdout: okDoc("acme/scored", "1.0.0").repeat(2) }),
      "ERR_EVAL_BAD_OUTPUT",
    ],
    [
      "a report that fails validation",
      run({ stdout: okDoc("acme/scored", "1.0.0", { ...REPORT, score: 99 }) }),
      "ERR_EVAL_BAD_OUTPUT",
    ],
    ["another id", run({ stdout: okDoc("acme/other", "1.0.0") }), "ERR_EVAL_IDENTITY_MISMATCH"],
    [
      "another version",
      run({ stdout: okDoc("acme/scored", "2.0.0") }),
      "ERR_EVAL_IDENTITY_MISMATCH",
    ],
    [
      "a non-zero exit",
      run({ code: 3, stdout: okDoc("acme/scored", "1.0.0"), stderrTail: "boom\nlast words\n" }),
      "ERR_EVAL_ROLE_FAILED",
    ],
  ])("%s is an error entry", async (_label, answer, code) => {
    const p = await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await score(fakeRole(() => answer));
    const entry = r["acme/scored@1.0.0"];
    expect(entry?.packageSha256).toBe(p.pkgSha);
    expect(entry !== undefined && "error" in entry ? entry.error.code : undefined).toBe(code);
    expect(readScores()).toEqual(r);
  });

  test("a non-zero exit names the exit code and the last stderr line", async () => {
    await publish({ id: "acme/scored", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await score(fakeRole(() => run({ code: 3, stderrTail: "boom\nlast words\n" })));
    const entry = r["acme/scored@1.0.0"];
    const message = entry !== undefined && "error" in entry ? entry.error.message : "";
    expect(message).toContain("3");
    expect(message).toContain("last words");
  });

  test("a role that throws is an error entry, and the next candidate is still scored", async () => {
    await publish({ id: "acme/first", evals: { "basic.eval.json": SUITE } });
    const second = await publish({ id: "acme/second", evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish two");
    const r = await score(
      fakeRole((ref) => {
        if (ref.startsWith("acme/first")) throw new Error("spawn exploded");
        return run({ stdout: okDoc("acme/second", "1.0.0") });
      }),
    );
    const first = r["acme/first@1.0.0"];
    expect(first !== undefined && "error" in first ? first.error.code : "").toBe(
      "ERR_EVAL_ROLE_FAILED",
    );
    expect(r["acme/second@1.0.0"]).toEqual({
      packageSha256: second.pkgSha,
      quality: QUALITY,
      baseline: BASELINE,
    });
  });

  test("a version that failed its eval binds nothing for the next candidate (sign will not sign it)", async () => {
    // Two first versions of one new id under different publisher keys. Were the failed 1.0.0
    // added to the bindings, 1.1.0 would be refused for its key; sign never signs 1.0.0, so
    // score must judge 1.1.0 exactly as sign will: against the signed index alone.
    await publish({ id: "acme/x", version: "1.0.0", evals: { "basic.eval.json": SUITE } });
    const next = await publish({
      id: "acme/x",
      version: "1.1.0",
      seed: OTHER_SEED,
      evals: { "basic.eval.json": SUITE },
    });
    pushMaintainer(fixture.repo, "main", "publish two");
    const r = await score(
      fakeRole((ref) =>
        ref === "acme/x@1.0.0"
          ? run({ code: 1, stderrTail: "failed" })
          : run({ stdout: okDoc("acme/x", "1.1.0") }),
      ),
    );
    expect(r["acme/x@1.1.0"]).toEqual({
      packageSha256: next.pkgSha,
      quality: QUALITY,
      baseline: BASELINE,
    });
  });

  test("a scored version binds the next candidate, as sign will", async () => {
    await publish({ id: "acme/x", version: "1.0.0", evals: { "basic.eval.json": SUITE } });
    await publish({
      id: "acme/x",
      version: "1.1.0",
      seed: OTHER_SEED,
      evals: { "basic.eval.json": SUITE },
    });
    pushMaintainer(fixture.repo, "main", "publish two");
    const r = await score(echoOk);
    expect(Object.keys(r)).toEqual(["acme/x@1.0.0"]);
    expect(fixture.summaries.join("\n")).toContain("extensions/acme/x/1.1.0");
  });

  test("a candidate that fails validation is not scored", async () => {
    await publish({ id: "acme/bad", badSignature: true, evals: { "basic.eval.json": SUITE } });
    pushMaintainer(fixture.repo, "main", "publish");
    const r = await score(echoOk);
    expect(r).toEqual({});
    expect(fixture.roleCalls).toEqual([]);
    expect(fixture.summaries.join("\n")).toContain("extensions/acme/bad/1.0.0");
  });
});
