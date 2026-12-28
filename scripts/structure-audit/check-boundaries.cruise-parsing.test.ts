import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NO_PATH, TS6 } from "./check-boundaries.test-helpers.ts";
import {
  CruiseOutputError,
  cruiseArgv,
  dependencyCruiserBin,
  formatViolation,
  PRELOAD_PATH,
  parseCruiseResult,
  repoInvocation,
  requiredSourceFiles,
} from "./check-boundaries.ts";
import { REPO_ROOT } from "./lib.ts";

describe("formatViolation", () => {
  test("a cycle prints the whole loop back to where it started", () => {
    expect(
      formatViolation(
        {
          ruleName: "no-circular",
          severity: "error",
          from: "a.ts",
          to: "b.ts",
          cycle: ["b.ts", "c.ts", "a.ts"],
        },
        null,
      ),
    ).toBe("  error no-circular: a.ts → b.ts → c.ts → a.ts");
  });
});

describe("parseCruiseResult", () => {
  /** The fields dependency-cruiser 18's `--output-type json` actually emits, trimmed. */
  function rawResult(environment: Record<string, unknown>): Record<string, unknown> {
    return {
      modules: [
        {
          source: "packages/gateway/src/a.ts",
          dependencies: [
            { module: "./b.ts", resolved: "packages/gateway/src/b.ts", couldNotResolve: false },
            { module: "./gone", resolved: "./gone", couldNotResolve: true },
          ],
        },
        { source: "packages/gateway/src/b.ts", dependencies: [] },
      ],
      summary: {
        violations: [
          {
            type: "cycle",
            from: "packages/gateway/src/a.ts",
            to: "packages/gateway/src/b.ts",
            rule: { severity: "error", name: "no-circular" },
            cycle: [
              { name: "packages/gateway/src/b.ts", dependencyTypes: ["local"] },
              { name: "packages/gateway/src/a.ts", dependencyTypes: ["local"] },
            ],
          },
        ],
        totalCruised: 2,
        ruleSetUsed: {
          forbidden: [
            { name: "no-circular", severity: "error", from: {}, to: { circular: true } },
            {
              name: "pal-isolation",
              severity: "error",
              comment: "PAL.",
              from: { path: "^packages/gateway/src/", pathNot: "index\\.ts$|/test/" },
              to: { path: "win32\\.ts$" },
            },
          ],
        },
        environment,
      },
    };
  }

  test("reads exactly the fields the audit judges", () => {
    const result = parseCruiseResult(
      rawResult({
        transpilersFound: [
          { name: "javascript", available: true, currentVersion: "acorn@8.18.0" },
          { name: "typescript", available: true, currentVersion: "typescript@6.0.3" },
        ],
      }),
    );
    expect(result).toEqual({
      modules: [
        {
          source: "packages/gateway/src/a.ts",
          dependencies: [
            { resolved: "packages/gateway/src/b.ts", couldNotResolve: false },
            { resolved: "./gone", couldNotResolve: true },
          ],
        },
        { source: "packages/gateway/src/b.ts", dependencies: [] },
      ],
      violations: [
        {
          ruleName: "no-circular",
          severity: "error",
          from: "packages/gateway/src/a.ts",
          to: "packages/gateway/src/b.ts",
          cycle: ["packages/gateway/src/b.ts", "packages/gateway/src/a.ts"],
        },
      ],
      rules: [
        { name: "no-circular", comment: null, from: NO_PATH, to: NO_PATH },
        {
          name: "pal-isolation",
          comment: "PAL.",
          from: { path: "^packages/gateway/src/", pathNot: "index\\.ts$|/test/" },
          to: { path: "win32\\.ts$", pathNot: null },
        },
      ],
      environmentIssues: [],
      typescript: TS6,
    });
  });

  test("an unavailable TypeScript transpiler, and its issue, are carried through", () => {
    const result = parseCruiseResult(
      rawResult({
        transpilersFound: [{ name: "typescript", available: false, currentVersion: "-" }],
        issues: [{ severity: "warn", name: "missing-typescript-transpiler", description: "d" }],
      }),
    );
    expect(result.typescript).toBeNull();
    expect(result.environmentIssues).toEqual([
      { name: "missing-typescript-transpiler", description: "d" },
    ]);
  });

  test("output it cannot read is rejected, never guessed at", () => {
    expect(() => parseCruiseResult([])).toThrow(CruiseOutputError);
    expect(() => parseCruiseResult({ modules: [] })).toThrow("result.summary is not an object");
    // dependency-cruiser reports the transpilers it found; a result without that list cannot say
    // whether TypeScript was parsed at all.
    expect(() => parseCruiseResult(rawResult({}))).toThrow(
      "summary.environment.transpilersFound is not an array",
    );
    const noSource = rawResult({ transpilersFound: [] });
    noSource["modules"] = [{ dependencies: [] }];
    expect(() => parseCruiseResult(noSource)).toThrow("modules[0].source is not a string");
  });
});

describe("requiredSourceFiles", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "boundaries-required-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function touch(rel: string): void {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, "export {};\n");
  }

  test("is the non-test TypeScript under gateway, cli and ui src, and nothing else", () => {
    for (const rel of [
      "packages/gateway/src/a.ts",
      "packages/gateway/src/deep/b.tsx",
      "packages/gateway/src/types.d.ts",
      "packages/gateway/src/a.test.ts",
      "packages/gateway/src/c.test.tsx",
      "packages/gateway/src/__fixtures__/sample.ts",
      "packages/gateway/src/notes.md",
      "packages/gateway/test/helper.ts",
      "packages/cli/src/main.ts",
      "packages/ui/src/App.tsx",
      "packages/docs/src/site.ts",
      "packages/admin-console/src/console.ts",
    ]) {
      touch(rel);
    }
    expect(requiredSourceFiles(root)).toEqual([
      "packages/cli/src/main.ts",
      "packages/gateway/src/a.ts",
      "packages/gateway/src/deep/b.tsx",
      "packages/gateway/src/types.d.ts",
      "packages/ui/src/App.tsx",
    ]);
  });
});

describe("cruiseArgv", () => {
  test("runs the dependency-cruiser CLI under the TypeScript 6 preload, in JSON mode", () => {
    const argv = cruiseArgv(REPO_ROOT, repoInvocation(REPO_ROOT));
    expect(argv.slice(0, 4)).toEqual([
      process.execPath,
      "--preload",
      PRELOAD_PATH,
      dependencyCruiserBin(REPO_ROOT),
    ]);
    expect(argv.slice(4)).toEqual([
      "--config",
      ".dependency-cruiser.cjs",
      "--no-progress",
      "--output-type",
      "json",
      "packages",
    ]);
  });

  test("refuses when dependency-cruiser is not installed", () => {
    const empty = mkdtempSync(join(tmpdir(), "boundaries-no-depcruise-"));
    try {
      expect(() => cruiseArgv(empty, repoInvocation(empty))).toThrow("is not installed");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
