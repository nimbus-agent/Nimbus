import { beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCheck } from "./check.ts";
import type { RoleRun, RunRole } from "./score-role.ts";
import { setupCheckTests } from "./testing/check.test-helpers.ts";
import { makeExtension, writePublish } from "./testing/registry-repo.ts";

// Each test copies real repositories and spawns git dozens of times.
setDefaultTimeout(60_000);

const fixture = setupCheckTests();
const { deps, openPr } = fixture;

describe("scoring a publish (the nimbus-gateway input)", () => {
  const SUITE = JSON.stringify({ format: 1, name: "basic", cases: [] });
  const REPORT = {
    scorer: 1,
    score: 50,
    cases: 2,
    passed: 1,
    rubrics: {
      exact: { cases: 2, passed: 1 },
      "json-match": { cases: 0, passed: 0 },
      "one-of": { cases: 0, passed: 0 },
    },
    results: [
      { suite: "basic", case: "a", rubric: "exact", pass: true, reason: null },
      { suite: "basic", case: "b", rubric: "exact", pass: false, reason: "mismatch" },
    ],
  };

  let roleCalls: { gateway: string; dir: string; timeoutMs: number | undefined }[];
  let gateway: string;

  beforeEach(() => {
    roleCalls = [];
    baselineCalls = [];
    gateway = join(fixture.tmp, "nimbus-gateway");
    writeFileSync(gateway, "not run: the role is faked");
  });

  const role =
    (answer: (dir: string) => RoleRun): RunRole =>
    async (gw, dir, timeoutMs) => {
      roleCalls.push({ gateway: gw, dir, timeoutMs });
      return answer(dir);
    };

  let baselineCalls: string[];
  const NL = String.fromCharCode(10);

  /** A fake baseline role: a passing baseline of 3 tools, or what `answer` says. */
  const baselineRole =
    (answer?: () => RoleRun): RunRole =>
    async (_gw, dir) => {
      baselineCalls.push(dir);
      return (
        answer?.() ?? {
          code: 0,
          stdout: `${JSON.stringify({ ok: true, extensionId: "acme/echo", version: "1.0.0", baseline: { scorer: 1, passed: true, tools: 3 } })}${NL}`,
          stderrTail: "",
          timedOut: false,
          overflow: false,
        }
      );
    };
  const okBaseline = baselineRole();

  const ok = (id: string): RoleRun => ({
    code: 0,
    stdout: `${JSON.stringify({ ok: true, extensionId: id, version: "1.0.0", report: REPORT })}\n`,
    stderrTail: "",
    timedOut: false,
    overflow: false,
  });

  /** `check` with `runRole`; `gw` is the `nimbus-gateway` input (`null`: not set). */
  const scored = (
    runRole: RunRole,
    gw: string | null = gateway,
    runBaseline: RunRole = okBaseline,
  ): Promise<void> =>
    runCheck(
      { workspace: fixture.repo.workspace, baseRef: "main", ...(gw !== null && { gateway: gw }) },
      { ...deps(), runRole, runBaseline },
    );

  test("an evals publish is scored and the summary reports the quality", async () => {
    const ext = await makeExtension(fixture.scratch, { evals: { "basic.eval.json": SUITE } });
    openPr((ws) => writePublish(ws, ext));
    await scored(
      role((dir) => {
        expect(readFileSync(join(dir, "evals", "basic.eval.json"), "utf8")).toBe(SUITE);
        return ok("acme/echo");
      }),
    );
    expect(roleCalls).toHaveLength(1);
    expect(roleCalls[0]?.gateway).toBe(gateway);
    // check scores one version and keeps the role's own deadline; only score has a run budget.
    expect(roleCalls[0]?.timeoutMs).toBeUndefined();
    const md = fixture.summaries[0] ?? "";
    expect(md).toContain("- **Quality:** quality 50/100 (1 of 2 cases passed)");
    expect(md).not.toContain("No runtime check of the package is performed");
    expect(md).toContain("asked to run the package's eval suites");
  });

  test("a failed eval is reported with its code, escaped, and the check still passes", async () => {
    const ext = await makeExtension(fixture.scratch, { evals: { "basic.eval.json": SUITE } });
    openPr((ws) => writePublish(ws, ext));
    await scored(
      role(() => ({
        code: 0,
        stdout: `${JSON.stringify({ ok: false, error: { code: "ERR_EVAL_SUITE_INVALID", message: "bad `x`\n# y" } })}\n`,
        stderrTail: "",
        timedOut: false,
        overflow: false,
      })),
    );
    const md = fixture.summaries[0] ?? "";
    expect(md).toContain(
      "- **Quality:** could not score: `ERR_EVAL_SUITE_INVALID` `` bad `x` # y ``",
    );
    expect(md).not.toContain("No runtime check of the package is performed");
    expect(fixture.logs.join("\n")).toContain("check passed: acme/echo@1.0.0");
  });

  test("a publish without evals/ is not scored, but gets a Baseline line and no Quality line", async () => {
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => writePublish(ws, ext));
    await scored(role(() => ok("acme/echo")));
    expect(roleCalls).toEqual([]);
    expect(baselineCalls).toHaveLength(1);
    const md = fixture.summaries[0] ?? "";
    expect(md).not.toContain("**Quality:**");
    expect(md).toContain("- **Baseline:** starts and lists 3 valid tools");
    // The sentence does not mention suites: only the server was asked to start, to list its tools.
    expect(md).not.toContain("eval suites");
    expect(md).toContain("was asked to start, up to twice");
    expect(md).not.toContain("started once");
    expect(md).not.toContain("No runtime check of the package is performed");
    expect(md).not.toMatch(/\b(works|passed all|safe)\b/i);
  });

  test("an evals publish gets both lines, the baseline first run", async () => {
    const ext = await makeExtension(fixture.scratch, { evals: { "basic.eval.json": SUITE } });
    openPr((ws) => writePublish(ws, ext));
    await scored(role(() => ok("acme/echo")));
    const md = fixture.summaries[0] ?? "";
    expect(md).toContain("- **Quality:** quality 50/100 (1 of 2 cases passed)");
    expect(md).toContain("- **Baseline:** starts and lists 3 valid tools");
    expect(baselineCalls).toHaveLength(1);
    expect(roleCalls).toHaveLength(1);
  });

  test("a failed baseline is stated by its code and the check still passes", async () => {
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => writePublish(ws, ext));
    await scored(
      role(() => ok("acme/echo")),
      gateway,
      baselineRole(() => ({
        code: 0,
        stdout: `${JSON.stringify({ ok: true, extensionId: "acme/echo", version: "1.0.0", baseline: { scorer: 1, passed: false, tools: 0, failure: "no-listing" } })}${NL}`,
        stderrTail: "",
        timedOut: false,
        overflow: false,
      })),
    );
    expect(fixture.summaries[0] ?? "").toContain("- **Baseline:** failed with `no-listing`");
    expect(fixture.warnings.join("\n")).toContain("nothing is signed in this mode");
    expect(fixture.warnings.join("\n")).not.toContain("still signed");
    expect(fixture.logs.join("\n")).toContain("check passed: acme/echo@1.0.0");
  });

  test("a gateway older than --baseline: the line says none, and why; the check passes", async () => {
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => writePublish(ws, ext));
    await scored(
      role(() => ok("acme/echo")),
      gateway,
      baselineRole(() => ({
        code: 2,
        stdout: "",
        stderrTail: "usage: __nimbus-eval",
        timedOut: false,
        overflow: false,
      })),
    );
    const md = fixture.summaries[0] ?? "";
    expect(md).toContain("- **Baseline:** none (`ERR_EVAL_ROLE_FAILED`)");
    expect(md).not.toContain("**Quality:**");
    // Nothing may have started, so the sentence says only what was asked for.
    expect(md).not.toContain("No runtime check of the package is performed");
    expect(md).toContain("was asked to start, up to twice");
    expect(md).not.toContain("started once");
    expect(fixture.warnings.join("\n")).toContain("nothing is signed in this mode");
    expect(fixture.warnings.join("\n")).not.toContain("signed without a baseline");
    expect(fixture.logs.join("\n")).toContain("check passed: acme/echo@1.0.0");
  });

  test("without the input an evals publish is not scored", async () => {
    const ext = await makeExtension(fixture.scratch, { evals: { "basic.eval.json": SUITE } });
    openPr((ws) => writePublish(ws, ext));
    await scored(
      role(() => ok("acme/echo")),
      null,
    );
    expect(roleCalls).toEqual([]);
    const md = fixture.summaries[0] ?? "";
    expect(md).not.toContain("**Quality:**");
    expect(md).toContain("No runtime check of the package is performed");
  });

  test("a relative or missing nimbus-gateway fails the check before anything runs", async () => {
    const ext = await makeExtension(fixture.scratch, { evals: { "basic.eval.json": SUITE } });
    openPr((ws) => writePublish(ws, ext));
    await expect(
      scored(
        role(() => ok("acme/echo")),
        "nimbus-gateway",
      ),
    ).rejects.toThrow('input "nimbus-gateway" must be an absolute path to an existing file');
    await expect(
      scored(
        role(() => ok("acme/echo")),
        join(fixture.tmp, "absent"),
      ),
    ).rejects.toThrow('input "nimbus-gateway" must be an absolute path to an existing file');
    expect(fixture.validated).toBe(0);
    expect(roleCalls).toEqual([]);
  });

  test("a long role error message is capped in the summary", async () => {
    const ext = await makeExtension(fixture.scratch, { evals: { "basic.eval.json": SUITE } });
    openPr((ws) => writePublish(ws, ext));
    await scored(
      role(() => ({
        code: 0,
        stdout: `${JSON.stringify({ ok: false, error: { code: "ERR_EVAL_SUITE_INVALID", message: "m".repeat(900) } })}\n`,
        stderrTail: "",
        timedOut: false,
        overflow: false,
      })),
    );
    const md = fixture.summaries[0] ?? "";
    expect(md).toContain(`\`${"m".repeat(300)}\``);
    expect(md).not.toContain("m".repeat(301));
    expect(md).toContain("a sign job given scores will not sign this version without one");
  });

  test("R8: with the gateway set a github-token is refused before anything runs", async () => {
    const ext = await makeExtension(fixture.scratch, { evals: { "basic.eval.json": SUITE } });
    openPr((ws) => writePublish(ws, ext));
    await expect(
      runCheck(
        { workspace: fixture.repo.workspace, baseRef: "main", gateway, githubToken: "tok" },
        { ...deps(), runRole: role(() => ok("acme/echo")), runBaseline: okBaseline },
      ),
    ).rejects.toThrow('input "github-token" must not be set with "nimbus-gateway" in check mode');
    expect(fixture.validated).toBe(0);
    expect(roleCalls).toEqual([]);
  });

  test("with the gateway set provenance is not verified; the summary defers it to sign", async () => {
    const ext = await makeExtension(fixture.scratch, {
      repository: "acme/echo",
      evals: { "basic.eval.json": SUITE },
    });
    openPr((ws) => writePublish(ws, ext));
    let verified = 0;
    await runCheck(
      { workspace: fixture.repo.workspace, baseRef: "main", gateway },
      {
        ...deps(),
        runRole: role(() => ok("acme/echo")),
        runBaseline: okBaseline,
        provenance: async () => {
          verified++;
          return { ok: false, reason: "should not be asked" };
        },
      },
    );
    expect(verified).toBe(0);
    expect(roleCalls).toHaveLength(1);
    expect(fixture.summaries[0] ?? "").toContain(
      "- **Provenance:** not verified here (this check runs extension code and holds no token); the sign job verifies `acme/echo` when it signs",
    );
  });

  test("without the gateway provenance is verified exactly as before", async () => {
    const ext = await makeExtension(fixture.scratch, {
      repository: "acme/echo",
      evals: { "basic.eval.json": SUITE },
    });
    openPr((ws) => writePublish(ws, ext));
    let verified = 0;
    await runCheck(
      { workspace: fixture.repo.workspace, baseRef: "main", githubToken: "tok" },
      {
        ...deps(),
        runRole: role(() => ok("acme/echo")),
        runBaseline: okBaseline,
        provenance: async () => {
          verified++;
          return { ok: false, reason: "no attestation" };
        },
      },
    );
    expect(verified).toBe(1);
    expect(roleCalls).toEqual([]);
    expect(fixture.summaries[0] ?? "").toContain(
      "- **Provenance:** none for `acme/echo` — `no attestation`",
    );
  });
});
