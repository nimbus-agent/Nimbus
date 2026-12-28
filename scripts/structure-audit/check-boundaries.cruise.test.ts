import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCruiseResult } from "./check-boundaries/cruise-result.ts";
import { dependencyCruiserBin, runCruise } from "./check-boundaries/cruise-runner.ts";

const summary = {
  violations: [],
  ruleSetUsed: {},
  environment: { transpilersFound: [] },
};
const result = (over: object) => ({ modules: [], summary: { ...summary, ...over } });

describe("parseCruiseResult", () => {
  test("defaults what a rule, an issue and the transpiler list may leave out", () => {
    const parsed = parseCruiseResult(
      result({
        ruleSetUsed: { forbidden: [{ name: "n", from: { path: "p" } }] },
        environment: {
          transpilersFound: [{ name: "typescript", available: true }],
          issues: [{ name: "i" }],
        },
      }),
    );
    expect(parsed.rules).toEqual([
      {
        name: "n",
        comment: null,
        from: { path: "p", pathNot: null },
        to: { path: null, pathNot: null },
      },
    ]);
    expect(parsed.environmentIssues).toEqual([{ name: "i", description: "" }]);
    expect(parsed.typescript).toBe("typescript");
  });

  const violation = { rule: { name: "n", severity: "error" }, from: "a", to: "b" };

  test.each([
    ["the top level", 1],
    ["result.summary", { modules: [] }],
    ["result.modules", { summary }],
    ["modules[0] is", { modules: [1], summary }],
    ["modules[0].dependencies[0]", { modules: [{ source: "a", dependencies: [1] }], summary }],
    ["modules[0].source", { modules: [{ dependencies: [] }], summary }],
    ["violations[0] is", result({ violations: [1] })],
    ["cycle[0]", result({ violations: [{ ...violation, cycle: [1] }] })],
    ["forbidden[0] is", result({ ruleSetUsed: { forbidden: [1] } })],
    ["forbidden[0].from", result({ ruleSetUsed: { forbidden: [{ name: "n", from: 1 }] } })],
    ["issues[0]", result({ environment: { transpilersFound: [], issues: [1] } })],
  ])("refuses a bad shape at %s", (where, raw) => {
    expect(() => parseCruiseResult(raw)).toThrow(where);
  });
});

const root = mkdtempSync(join(tmpdir(), "cruise-runner-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function install(name: string, manifest: string): string {
  const dir = join(root, name, "node_modules", "dependency-cruiser");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), manifest);
  return join(root, name);
}

describe("the cruise child", () => {
  test("refuses a missing package and a manifest with no bin", () => {
    expect(() => dependencyCruiserBin(join(root, "absent"))).toThrow("is not installed");
    expect(() => dependencyCruiserBin(install("nobin", "{}"))).toThrow("bin entry");
  });

  test.each([
    [2, "", "exited 2: why"],
    [0, "nope", "printed no JSON"],
    [0, "{}", "not the shape this audit reads"],
  ])("fails a run that exits %i and prints %p", (exitCode, stdout, error) => {
    const repo = install("ok", '{"bin":{"dependency-cruiser":"cli.mjs"}}');
    const spy = spyOn(Bun, "spawnSync").mockReturnValue({
      exitCode,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from("why"),
    } as never);
    try {
      const run = runCruise(repo, { cwd: repo, config: "c", targets: [] });
      expect(run.ok ? "" : run.error).toContain(error);
    } finally {
      spy.mockRestore();
    }
  });
});
