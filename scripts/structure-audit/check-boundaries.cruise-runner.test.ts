import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TS6 } from "./check-boundaries.test-helpers.ts";
import { assessCruise, PRELOAD_PATH, requiredSourceFiles, runCruise } from "./check-boundaries.ts";
import { REPO_ROOT } from "./lib.ts";

/** The version the root `typescript-compiler-api` alias installed: what the preload must serve. */
function aliasVersion(): string {
  const manifest: unknown = createRequire(join(REPO_ROOT, "package.json"))(
    "typescript-compiler-api/package.json",
  );
  if (typeof manifest !== "object" || manifest === null || !("version" in manifest)) {
    throw new Error("typescript-compiler-api/package.json has no version");
  }
  return String(manifest.version);
}

describe("the check-boundaries.ts script itself, with a canned cruise", () => {
  // Its `import.meta.main` block only prints and exits, and these run that REAL block to both exit
  // codes over the real checkout's sources. A preload replaces Bun.spawnSync in the script's own
  // process, never this one, so its cruise returns cruise.json instead of running dependency-cruiser.
  // The stand-in also returns a marker as the cruise's stderr, which the script forwards: a run that
  // did not go through it fails these on the marker, rather than passing for some other reason.
  const SCRIPT = join(import.meta.dir, "check-boundaries.ts");
  const MARKER = "canned cruise: served by the test preload; dependency-cruiser did not run";
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "boundaries-script-"));
    writeFileSync(
      join(dir, "canned-cruise.mjs"),
      `import { readFileSync } from "node:fs";
const stdout = readFileSync(new URL("./cruise.json", import.meta.url));
Bun.spawnSync = () => ({ exitCode: 0, stdout, stderr: Buffer.from(${JSON.stringify(MARKER)}) });
`,
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** dependency-cruiser's raw JSON, as `runCruise` parses it, under two live rules. */
  function rawCruise(modules: readonly unknown[], environment: Record<string, unknown>): unknown {
    return {
      modules,
      summary: {
        violations: [],
        ruleSetUsed: {
          forbidden: [
            { name: "no-circular", severity: "error", from: {}, to: { circular: true } },
            {
              name: "cli-no-import-gateway",
              severity: "error",
              from: { path: "^packages/cli/src" },
              to: { path: "^packages/gateway/src" },
            },
          ],
        },
        environment,
      },
    };
  }

  function runScript(cruise: unknown): { exitCode: number | null; stdout: string; stderr: string } {
    writeFileSync(join(dir, "cruise.json"), JSON.stringify(cruise));
    const preload = join(dir, "canned-cruise.mjs");
    const proc = Bun.spawnSync([process.execPath, "--preload", preload, SCRIPT], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  }

  test("an inert cruise exits 1 and prints no OK", () => {
    const n = requiredSourceFiles(REPO_ROOT).length;
    const run = runScript(
      rawCruise([{ source: "packages/docs/astro.config.mjs", dependencies: [] }], {
        transpilersFound: [{ name: "typescript", available: false, currentVersion: "-" }],
        issues: [{ severity: "warn", name: "missing-typescript-transpiler", description: "none" }],
      }),
    );
    expect(run.stderr).toContain(MARKER);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("the cruise did not check the code it guards, so it cannot pass:");
    expect(run.stderr).toContain(`${n} of ${n} required source files`);
  }, 60_000);

  test("a cruise that read every real source exits 0 with the OK line", () => {
    const required = requiredSourceFiles(REPO_ROOT);
    const n = required.length;
    const modules = required.map((source, i) => ({
      source,
      dependencies: [{ resolved: required[(i + 1) % n] ?? source, couldNotResolve: false }],
    }));
    const run = runScript(
      rawCruise(modules, {
        transpilersFound: [{ name: "typescript", available: true, currentVersion: TS6 }],
      }),
    );
    expect(run.stderr).toContain(MARKER);
    expect(run.stdout).toBe(
      `audit:boundaries: OK (${n} modules, ${n} dependencies cruised with ${TS6}; ${n}/${n} required sources covered; 2 rules)\n`,
    );
    expect(run.exitCode).toBe(0);
  }, 60_000);
});

test("`audit:boundaries` runs this wrapper, never a bare dependency-cruiser", () => {
  // A bare `bunx dependency-cruiser` is exactly the invocation that went inert, and nothing
  // downstream can tell: it exits 0 either way.
  const pkg: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const scripts =
    typeof pkg === "object" && pkg !== null && "scripts" in pkg ? pkg.scripts : undefined;
  const script =
    typeof scripts === "object" && scripts !== null && "audit:boundaries" in scripts
      ? scripts["audit:boundaries"]
      : undefined;
  expect(script).toBe("bun scripts/structure-audit/check-boundaries.ts");
});

describe("dependency-cruiser-ts6-preload", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "boundaries-preload-"));
    // A typescript@7 exactly where node resolution from `dir` finds it. That is the situation
    // bun's isolated linker sometimes creates for dependency-cruiser, made deterministic here.
    const fakeTs7 = join(dir, "node_modules", "typescript");
    mkdirSync(fakeTs7, { recursive: true });
    writeFileSync(
      join(fakeTs7, "package.json"),
      JSON.stringify({ name: "typescript", version: "7.0.2", main: "index.js" }),
    );
    writeFileSync(join(fakeTs7, "index.js"), 'module.exports = { version: "7.0.2" };\n');
    // The three lookups dependency-cruiser makes: the manifest for its version gate,
    // `require.resolve` for whether it scans .ts/.tsx files at all (any truthy answer will do, so
    // the probe asks only whether it is the planted 7), and the module itself, i.e. the compiler.
    writeFileSync(
      join(dir, "probe.mjs"),
      `import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const manifest = require("typescript/package.json");
const planted = realpathSync(fileURLToPath(new URL("./node_modules/typescript/index.js", import.meta.url)));
let resolve;
try {
  const found = require.resolve("typescript");
  resolve = existsSync(found) && realpathSync(found) === planted ? "the planted typescript@7" : "not the planted typescript@7";
} catch {
  resolve = "threw";
}
const loaded = await import("typescript");
const ts = loaded.default ?? loaded;
console.log(JSON.stringify({ manifest: manifest.version, resolve, module: ts.version, transpileModule: typeof ts.transpileModule }));
`,
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function probe(preload: readonly string[]): unknown {
    const proc = Bun.spawnSync([process.execPath, ...preload, join(dir, "probe.mjs")], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    if (proc.exitCode !== 0) throw new Error(`probe exited ${proc.exitCode}: ${proc.stderr}`);
    return JSON.parse(proc.stdout.toString());
  }

  test("answers all three typescript lookups with the alias, even where typescript@7 is installed", () => {
    // Negative control: without the preload the installed 7 wins all three lookups. That is the
    // inert case, and it shows the probe can tell the two apart.
    expect(probe([])).toEqual({
      manifest: "7.0.2",
      resolve: "the planted typescript@7",
      module: "7.0.2",
      transpileModule: "undefined",
    });
    expect(probe(["--preload", PRELOAD_PATH])).toEqual({
      manifest: aliasVersion(),
      resolve: "not the planted typescript@7",
      module: aliasVersion(),
      transpileModule: "function",
    });
  }, 60_000);
});

describe("runCruise: the real dependency-cruiser, under the preload", () => {
  let fixture: string;

  beforeEach(() => {
    fixture = mkdtempSync(join(tmpdir(), "boundaries-cruise-"));
    const files: Record<string, string> = {
      ".dependency-cruiser.cjs": `module.exports = {
  forbidden: [
    { name: "no-circular", severity: "error", comment: "No cycles.", from: {}, to: { circular: true } },
    {
      name: "cli-no-import-gateway",
      severity: "error",
      comment: "CLI talks IPC.",
      from: { path: "^src/cli" },
      to: { path: "^src/gateway" },
    },
  ],
  options: { doNotFollow: { path: "node_modules" }, includeOnly: "^src/" },
};
`,
      // A value cycle, a forbidden cross-"package" import, and one edge per module.
      "src/a.ts": 'import { b } from "./b.ts";\nexport const a = (): number => b + 1;\n',
      "src/b.ts":
        'import { a } from "./a.ts";\nexport const b = 1;\nexport const viaA = (): number => a();\n',
      "src/cli/x.ts": 'import { y } from "../gateway/y.ts";\nexport const x: number = y;\n',
      "src/gateway/y.ts": 'import { b } from "../b.ts";\nexport const y: number = b;\n',
    };
    for (const [rel, body] of Object.entries(files)) {
      const full = join(fixture, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, body);
    }
  });

  afterEach(() => {
    rmSync(fixture, { recursive: true, force: true });
  });

  test("parses TypeScript with the alias's compiler and reports the cycle and the forbidden import", () => {
    const run = runCruise(REPO_ROOT, {
      cwd: fixture,
      config: ".dependency-cruiser.cjs",
      targets: ["src"],
    });
    if (!run.ok) throw new Error(run.error);

    // dependency-cruiser must report the alias's compiler. On a checkout where bun happened to
    // link typescript@6 for it, this would also hold WITHOUT the preload. The preload test above
    // is the one that cannot pass by luck.
    expect(run.result.typescript).toBe(`typescript@${aliasVersion()}`);
    expect(run.result.environmentIssues).toEqual([]);

    const required = ["src/a.ts", "src/b.ts", "src/cli/x.ts", "src/gateway/y.ts"];
    expect(run.result.modules.map((m) => m.source).sort()).toEqual(required);

    const verdict = assessCruise(run.result, required);
    expect(verdict.inert).toEqual([]);
    expect([...verdict.violations].sort()).toEqual([
      "  error cli-no-import-gateway: src/cli/x.ts → src/gateway/y.ts\n      CLI talks IPC.",
      "  error no-circular: src/a.ts → src/b.ts → src/a.ts\n      No cycles.",
    ]);
  }, 60_000);
});
