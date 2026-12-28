import { describe, expect, test } from "bun:test";
import { JUNIT_HOOKS, LOG_CLEAN_FAILURES } from "./test-with-retry.test-helpers.ts";
import { type Deps, failingCases, type Limits, main } from "./test-with-retry.ts";

describe("main", () => {
  type Attempt = { code: number; output: string; junit?: string };

  function harness(attempts: Attempt[]) {
    const ran: string[][] = [];
    const limitsSeen: Limits[] = [];
    const files = new Map<string, string>();
    const emitted: string[] = [];
    const summary: string[] = [];
    const deps: Deps = {
      run: async (argv, limits) => {
        ran.push([...argv]);
        limitsSeen.push(limits);
        const a = attempts[ran.length - 1];
        if (a === undefined) throw new Error("unexpected attempt");
        const out = argv.find((x) => x.startsWith("--reporter-outfile="))?.split("=")[1];
        if (a.junit !== undefined && out !== undefined) files.set(out, a.junit);
        return { code: a.code, output: a.output };
      },
      readText: async (path) => files.get(path),
      writeText: async (path, text) => {
        files.set(path, text);
      },
      removeFile: async (path) => {
        files.delete(path);
      },
      appendSummary: async (md) => {
        summary.push(md);
      },
      emit: (line) => {
        emitted.push(line);
      },
    };
    return { deps, ran, limitsSeen, files, emitted, summary };
  }

  const CMD = [
    "--label=windows-2025, 2/2",
    "--cap-seconds=1500",
    "--report-dir=/rt",
    "--",
    "bun",
    "test",
    "packages/gateway",
    "scripts",
    "--timeout=60000",
    "--parallel",
    "--shard=2/2",
  ];

  test("a green first attempt runs once and exits 0", async () => {
    const h = harness([{ code: 0, output: " 5 pass\n 0 fail\nRan 5 tests across 1 file. [1s]\n" }]);
    expect(await main(CMD, h.deps)).toBe(0);
    expect(h.ran).toHaveLength(1);
    expect(h.ran[0]).toContain("--reporter-outfile=/rt/junit-attempt-1.xml");
    expect(h.emitted.filter((l) => l.startsWith("::warning") || l.startsWith("::error"))).toEqual(
      [],
    );
  });

  test("an attributable failure retries only the failing files, and a pass exits 0 with a warning", async () => {
    const h = harness([
      { code: 1, output: LOG_CLEAN_FAILURES, junit: JUNIT_HOOKS },
      { code: 0, output: " 3 pass\n 0 fail\nRan 3 tests across 2 files. [1s]\n" },
    ]);
    expect(await main(CMD, h.deps)).toBe(0);
    expect(h.ran[1]?.slice(0, 4)).toEqual([
      "bun",
      "test",
      "./f-beforeall.test.ts",
      "./i-nested.test.ts",
    ]);
    expect(h.ran[1]).not.toContain("--shard=2/2");
    expect(h.emitted.find((l) => l.startsWith("::warning"))).toStartWith(
      "::warning title=Retry masked a failure::",
    );
    expect(h.summary.join("")).toContain("needed a retry");
  });

  test("a killed first attempt re-runs the whole command unchanged", async () => {
    const h = harness([
      { code: 124, output: "(pass) a [1ms]\n" },
      { code: 0, output: " 9 pass\n 0 fail\nRan 9 tests across 3 files. [1s]\n" },
    ]);
    expect(await main(CMD, h.deps)).toBe(0);
    const strip = (argv: string[] | undefined) =>
      (argv ?? []).filter((a) => !a.startsWith("--reporter"));
    expect(strip(h.ran[1])).toEqual(strip(h.ran[0]));
  });

  test("two failing attempts exit with the second attempt's code and name its failures", async () => {
    const h = harness([
      { code: 1, output: LOG_CLEAN_FAILURES, junit: JUNIT_HOOKS },
      { code: 1, output: LOG_CLEAN_FAILURES, junit: JUNIT_HOOKS },
    ]);
    expect(await main(CMD, h.deps)).toBe(1);
    expect(h.emitted.filter((l) => l.startsWith("::error file="))).toHaveLength(2);
  });

  test("the test output is fenced off from workflow-command processing", async () => {
    const h = harness([{ code: 0, output: "" }]);
    await main(CMD, h.deps);
    const stop = h.emitted.find((l) => l.startsWith("::stop-commands::"));
    expect(stop).toBeDefined();
    const token = stop?.slice("::stop-commands::".length) ?? "";
    expect(token.length).toBeGreaterThanOrEqual(16);
    expect(h.emitted).toContain(`::${token}::`);
  });

  test("a stale report from an earlier attempt is removed before each attempt runs", async () => {
    const h = harness([
      { code: 124, output: "" },
      { code: 124, output: "" },
    ]);
    h.files.set("/rt/junit-attempt-1.xml", JUNIT_HOOKS);
    expect(await main(CMD, h.deps)).toBe(124);
    // Had the stale file survived, attempt 1 would have looked attributable and been retried
    // as a targeted run of the old report's files.
    expect(h.ran[1]).toContain("--shard=2/2");
  });

  test("--final-junit receives the merged report after a targeted retry", async () => {
    const h = harness([
      { code: 1, output: LOG_CLEAN_FAILURES, junit: JUNIT_HOOKS },
      {
        code: 0,
        output: " 2 pass\n 0 fail\nRan 2 tests across 2 files. [1s]\n",
        junit: `<testsuites name="bun test" tests="2" failures="0"><testsuite name="f-beforeall.test.ts" file="f-beforeall.test.ts" tests="1" failures="0" time="0.1"><testcase name="t" file="f-beforeall.test.ts" line="1" /></testsuite><testsuite name="i-nested.test.ts" file="i-nested.test.ts" tests="1" failures="0" time="0.1"><testcase name="t" file="i-nested.test.ts" line="1" /></testsuite></testsuites>`,
      },
    ]);
    expect(
      await main(
        [...CMD.slice(0, 3), "--final-junit=/out/junit-unit.xml", ...CMD.slice(3)],
        h.deps,
      ),
    ).toBe(0);
    expect(failingCases(h.files.get("/out/junit-unit.xml") ?? "")).toEqual([]);
  });

  test("hands both limits to every attempt, and no silence limit when none was given", async () => {
    const h = harness([
      { code: 124, output: "" },
      { code: 0, output: " 1 pass\n 0 fail\nRan 1 test across 1 file. [1s]\n" },
    ]);
    const withSilence = [...CMD.slice(0, 2), "--silence-seconds=300", ...CMD.slice(2)];
    expect(await main(withSilence, h.deps)).toBe(0);
    expect(h.limitsSeen).toEqual([
      { capSeconds: 1500, silenceSeconds: 300 },
      { capSeconds: 1500, silenceSeconds: 300 },
    ]);

    const plain = harness([{ code: 0, output: "" }]);
    await main(CMD, plain.deps);
    expect(plain.limitsSeen).toEqual([{ capSeconds: 1500, silenceSeconds: undefined }]);
  });

  test("refuses a silence limit it cannot use instead of running without one", async () => {
    for (const bad of ["--silence-seconds=0", "--silence-seconds=-5", "--silence-seconds=soon"]) {
      const h = harness([]);
      expect(await main([...CMD.slice(0, 2), bad, ...CMD.slice(2)], h.deps)).toBe(2);
      expect(h.ran).toHaveLength(0);
    }
  });

  test("refuses a command that is not `bun test`, or that sets its own reporter", async () => {
    const h = harness([]);
    expect(
      await main(
        ["--label=L", "--cap-seconds=10", "--report-dir=/rt", "--", "npm", "test"],
        h.deps,
      ),
    ).toBe(2);
    expect(
      await main(
        [
          "--label=L",
          "--cap-seconds=10",
          "--report-dir=/rt",
          "--",
          "bun",
          "test",
          "a",
          "--reporter=junit",
        ],
        h.deps,
      ),
    ).toBe(2);
    expect(h.ran).toHaveLength(0);
  });
});
