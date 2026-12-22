import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NO_PATH, TS6 } from "./check-boundaries.test-helpers.ts";
import {
  assessCruise,
  auditBoundaries,
  type CruiseInvocation,
  type CruiseResult,
  type CruiseRun,
  type CruiseViolation,
  decide,
  type ForbiddenRule,
  REQUIRED_SOURCES_GLOB,
  repoInvocation,
} from "./check-boundaries.ts";

/** Rules shaped like `.dependency-cruiser.cjs`'s own: one unscoped, two path-scoped. */
const RULES: readonly ForbiddenRule[] = [
  { name: "no-circular", comment: "No cycles.", from: NO_PATH, to: NO_PATH },
  {
    name: "cli-no-import-gateway",
    comment: "CLI talks IPC.",
    from: { path: "^packages/cli/src", pathNot: null },
    to: { path: "^packages/gateway/src", pathNot: null },
  },
  {
    name: "pal-isolation",
    comment: "PAL only through platform/index.ts.",
    from: { path: "^packages/gateway/src/", pathNot: "^packages/gateway/src/platform/index\\.ts$" },
    to: { path: "^packages/gateway/src/platform/(win32|darwin|linux)\\.ts$", pathNot: null },
  },
];

const REQUIRED = [
  "packages/cli/src/main.ts",
  "packages/gateway/src/engine.ts",
  "packages/gateway/src/platform/index.ts",
  "packages/gateway/src/platform/win32.ts",
];

/**
 * A cruise that read every REQUIRED file, each importing the next, so it sits exactly ON the
 * one-edge-per-module floor rather than comfortably above it.
 */
function healthy(overrides: Partial<CruiseResult> = {}): CruiseResult {
  return {
    modules: REQUIRED.map((source, i) => ({
      source,
      dependencies: [
        { resolved: REQUIRED[(i + 1) % REQUIRED.length] ?? source, couldNotResolve: false },
      ],
    })),
    violations: [],
    rules: RULES,
    environmentIssues: [],
    typescript: TS6,
    ...overrides,
  };
}

/** The line a pass over `healthy()` against REQUIRED prints. */
const HEALTHY_OK = `audit:boundaries: OK (4 modules, 4 dependencies cruised with ${TS6}; 4/4 required sources covered; 3 rules)`;

/**
 * The exact shape `bunx dependency-cruiser` printed on main whenever bun linked typescript@7: the
 * one .mjs file, no edges, its own environment warning, exit 0, "no violations found".
 */
const TS7_INERT: CruiseResult = {
  modules: [{ source: "packages/docs/astro.config.mjs", dependencies: [] }],
  violations: [],
  rules: RULES,
  environmentIssues: [
    {
      name: "missing-typescript-transpiler",
      description:
        "dependency-cruiser detected a TypeScript environment,\r\n    but not a compatible TypeScript compiler",
    },
  ],
  typescript: null,
};

const CLI_IMPORTS_GATEWAY: CruiseViolation = {
  ruleName: "cli-no-import-gateway",
  severity: "error",
  from: "packages/cli/src/main.ts",
  to: "packages/gateway/src/engine.ts",
  cycle: [],
};

const ADVISORY_WARNING: CruiseViolation = {
  ruleName: "advisory",
  severity: "warn",
  from: "packages/gateway/src/engine.ts",
  to: "packages/gateway/src/platform/index.ts",
  cycle: [],
};

/** How the audit prints those two: the error with its rule's comment, the warning without one. */
const CLI_IMPORTS_GATEWAY_LINE =
  "  error cli-no-import-gateway: packages/cli/src/main.ts → packages/gateway/src/engine.ts\n      CLI talks IPC.";
const ADVISORY_WARNING_LINE =
  "  warn advisory: packages/gateway/src/engine.ts → packages/gateway/src/platform/index.ts";

describe("assessCruise", () => {
  test("passes a cruise that read every required file and resolved its imports", () => {
    // RULES includes `no-circular`, whose sides carry no path: it is not a liveness subject, and
    // judging it one would fail this.
    const verdict = assessCruise(healthy(), REQUIRED);
    expect(verdict).toEqual({
      violations: [],
      warnings: [],
      inert: [],
      summary: `4 modules, 4 dependencies cruised with ${TS6}; 4/4 required sources covered; 3 rules`,
    });
  });

  test("fails the inert cruise TypeScript 7 produced, for every reason it was inert", () => {
    const verdict = assessCruise(TS7_INERT, REQUIRED);
    expect(verdict.violations).toEqual([]);
    expect(verdict.inert).toHaveLength(4);
    const [issue, compiler, coverage, edges] = verdict.inert;
    expect(issue).toBe(
      "dependency-cruiser reported 'missing-typescript-transpiler': dependency-cruiser detected a TypeScript environment, but not a compatible TypeScript compiler",
    );
    expect(compiler).toContain("found no usable TypeScript compiler");
    expect(coverage).toContain("4 of 4 required source files");
    expect(edges).toContain("only 0 resolved dependencies across 1 modules");
    // Every path-scoped rule LOOKS dead on an empty cruise. Reporting that would advise deleting
    // healthy rules, so liveness waits for a cruise that is otherwise complete.
    expect(verdict.inert.join("\n")).not.toContain("can never fire");
    expect(verdict.summary).toContain("with NO TypeScript compiler; 0/4 required sources covered");
  });

  test("an environment issue alone fails a cruise that otherwise looks complete", () => {
    const verdict = assessCruise(
      healthy({ environmentIssues: [{ name: "missing-swc-transpiler", description: "" }] }),
      REQUIRED,
    );
    expect(verdict.inert).toEqual(["dependency-cruiser reported 'missing-swc-transpiler': "]);
  });

  test("one required file the cruise never read fails, and is named", () => {
    const cruise = healthy();
    const verdict = assessCruise(
      { ...cruise, modules: cruise.modules.filter((m) => m.source !== REQUIRED[1]) },
      REQUIRED,
    );
    expect(verdict.inert).toHaveLength(1);
    expect(verdict.inert[0]).toContain("1 of 4 required source files");
    expect(verdict.inert[0]).toContain(
      `were never cruised, so no rule could fire on them: ${REQUIRED[1]}`,
    );
  });

  test("an empty required set fails instead of passing vacuously", () => {
    const verdict = assessCruise(healthy(), []);
    expect(verdict.inert).toHaveLength(1);
    expect(verdict.inert[0]).toContain("found no source files matching");
  });

  test("fewer resolved dependencies than modules fails, and unresolved ones do not count", () => {
    const cruise = healthy();
    const [first, ...rest] = cruise.modules;
    if (first === undefined) throw new Error("fixture has no modules");
    const unresolved = {
      ...first,
      dependencies: [{ resolved: "./gone.ts", couldNotResolve: true }],
    };
    const verdict = assessCruise({ ...cruise, modules: [unresolved, ...rest] }, REQUIRED);
    expect(verdict.inert).toHaveLength(1);
    expect(verdict.inert[0]).toContain("only 3 resolved dependencies across 4 modules");
  });

  test("a rule whose from-side matches no module can never fire", () => {
    const dead: ForbiddenRule = {
      name: "mcp-connectors-only-import-sdk",
      comment: null,
      from: { path: "^packages/mcp-connectors/[^/]+/src", pathNot: null },
      to: { path: "^packages/(gateway|cli|ui)/", pathNot: null },
    };
    const verdict = assessCruise(healthy({ rules: [...RULES, dead] }), REQUIRED);
    expect(verdict.inert).toEqual([
      "rule 'mcp-connectors-only-import-sdk' can never fire: no cruised module matches its from.path /^packages/mcp-connectors/[^/]+/src/. Fix the path, or delete a rule whose subject no longer exists.",
    ]);
  });

  test("a rule whose to-side matches no module can never fire", () => {
    const dead: ForbiddenRule = {
      name: "renamed-target",
      comment: null,
      from: { path: "^packages/gateway/src/", pathNot: null },
      to: { path: "^packages/gateway/src/platform/win32/index\\.ts$", pathNot: null },
    };
    const verdict = assessCruise(healthy({ rules: [...RULES, dead] }), REQUIRED);
    expect(verdict.inert).toHaveLength(1);
    expect(verdict.inert[0]).toContain("rule 'renamed-target' can never fire");
    expect(verdict.inert[0]).toContain("its to.path");
  });

  test("pathNot is honoured: a side whose only matches it excludes is dead", () => {
    const dead: ForbiddenRule = {
      name: "self-excluding",
      comment: null,
      from: {
        path: "^packages/gateway/src/platform/index\\.ts$",
        pathNot: "/platform/index\\.ts$",
      },
      to: NO_PATH,
    };
    const verdict = assessCruise(healthy({ rules: [...RULES, dead] }), REQUIRED);
    expect(verdict.inert).toHaveLength(1);
    expect(verdict.inert[0]).toContain("rule 'self-excluding' can never fire");
    expect(verdict.inert[0]).toContain("(minus pathNot //platform/index\\.ts$/)");
  });

  test("a cruise that loaded no rules fails, since nothing could have fired", () => {
    const verdict = assessCruise(healthy({ rules: [] }), REQUIRED);
    expect(verdict.inert).toHaveLength(1);
    expect(verdict.inert[0]).toContain("loaded no forbidden rules");
  });

  test("error-severity violations fail with the rule comment; other severities only warn", () => {
    const verdict = assessCruise(
      healthy({ violations: [CLI_IMPORTS_GATEWAY, ADVISORY_WARNING] }),
      REQUIRED,
    );
    expect(verdict.violations).toEqual([CLI_IMPORTS_GATEWAY_LINE]);
    expect(verdict.warnings).toEqual([ADVISORY_WARNING_LINE]);
    expect(verdict.inert).toEqual([]);
  });
});

describe("decide: the exit code CI reads", () => {
  const ran = (result: CruiseResult, stderr = ""): CruiseRun => ({ ok: true, result, stderr });

  test("a healthy cruise exits 0 with one OK line and nothing on stderr", () => {
    expect(decide(ran(healthy()), REQUIRED)).toEqual({
      exitCode: 0,
      stdout: [HEALTHY_OK],
      stderr: [],
    });
  });

  test("an inert cruise exits 1, prints no OK, and gives every reason", () => {
    // The regression this gate exists to stop is exactly this: every reason printed, exit 0.
    const reasons = assessCruise(TS7_INERT, REQUIRED).inert;
    expect(reasons).toHaveLength(4);
    expect(decide(ran(TS7_INERT), REQUIRED)).toEqual({
      exitCode: 1,
      stdout: [],
      stderr: [
        "audit:boundaries: the cruise did not check the code it guards, so it cannot pass:",
        ...reasons.map((reason) => `  - ${reason}`),
        "audit:boundaries: 1 modules, 0 dependencies cruised with NO TypeScript compiler; 0/4 required sources covered; 3 rules",
      ],
    });
  });

  test("an error-severity violation exits 1 and names it", () => {
    expect(decide(ran(healthy({ violations: [CLI_IMPORTS_GATEWAY] })), REQUIRED)).toEqual({
      exitCode: 1,
      stdout: [],
      stderr: [
        "audit:boundaries: 1 boundary violation(s):",
        CLI_IMPORTS_GATEWAY_LINE,
        `audit:boundaries: 4 modules, 4 dependencies cruised with ${TS6}; 4/4 required sources covered; 3 rules`,
      ],
    });
  });

  test("warnings alone exit 0, printed after dependency-cruiser's own stderr", () => {
    const run = ran(
      healthy({ violations: [ADVISORY_WARNING] }),
      "a notice from dependency-cruiser",
    );
    expect(decide(run, REQUIRED)).toEqual({
      exitCode: 0,
      stdout: [HEALTHY_OK],
      stderr: ["a notice from dependency-cruiser", ADVISORY_WARNING_LINE],
    });
  });

  test("a run that produced no result exits 1 with its error", () => {
    expect(decide({ ok: false, error: "dependency-cruiser exited 2: boom" }, REQUIRED)).toEqual({
      exitCode: 1,
      stdout: [],
      stderr: ["audit:boundaries: dependency-cruiser exited 2: boom"],
    });
  });
});

describe("auditBoundaries: one checkout, start to finish", () => {
  let root: string;

  beforeEach(() => {
    // A checkout whose sources are exactly REQUIRED, so `healthy()` is a cruise of all of it.
    root = mkdtempSync(join(tmpdir(), "boundaries-audit-"));
    for (const rel of REQUIRED) {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, "export {};\n");
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("cruises the checkout it is given and passes a cruise that read all of it", () => {
    const calls: Array<readonly [string, CruiseInvocation]> = [];
    const outcome = auditBoundaries(root, (repoRoot, invocation) => {
      calls.push([repoRoot, invocation]);
      return { ok: true, result: healthy(), stderr: "" };
    });
    expect(calls).toEqual([[root, repoInvocation(root)]]);
    expect(outcome).toEqual({ exitCode: 0, stdout: [HEALTHY_OK], stderr: [] });
  });

  test("judges coverage against every source in that checkout, so a skipped one fails", () => {
    // The LAST source in sorted order: judging only a prefix of the set cannot fail this.
    const skipped = REQUIRED.at(-1);
    const cruise = healthy();
    const outcome = auditBoundaries(root, () => ({
      ok: true,
      result: { ...cruise, modules: cruise.modules.filter((m) => m.source !== skipped) },
      stderr: "",
    }));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stdout).toEqual([]);
    expect(outcome.stderr).toContain(
      `  - 1 of 4 required source files (${REQUIRED_SOURCES_GLOB}, non-test) were never cruised, so no rule could fire on them: ${skipped}`,
    );
  });
});
