import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { sidecarNames } from "../desktop/check-desktop-bundle.ts";
import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * What a few CI jobs run, and where. Each of these is invisible when it goes wrong: the job stays
 * green and only takes longer, fills the cache store, or checks nothing.
 */

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, string>;
}

interface Job {
  readonly if?: string;
  readonly strategy?: { readonly matrix?: Record<string, unknown> };
  readonly needs?: readonly string[];
  readonly env?: Record<string, string>;
  readonly permissions?: Record<string, string>;
  readonly "timeout-minutes"?: number;
  readonly steps?: readonly Step[];
}

interface Workflow {
  readonly on?: unknown;
  readonly permissions?: Record<string, string>;
  readonly jobs?: Record<string, Job>;
}

const read = (path: string): string => readFileSync(join(REPO_ROOT, ".github", path), "utf8");
const workflow = (name: string): Workflow => loadYaml(read(`workflows/${name}`)) as Workflow;
const actionSteps = (name: string): readonly Step[] =>
  (loadYaml(read(`actions/${name}/action.yml`)) as { runs: { steps: Step[] } }).runs.steps;

function job(file: string, id: string): Job {
  const found = workflow(file).jobs?.[id];
  if (found === undefined) throw new Error(`${file} has no job ${id}`);
  return found;
}

const runLines = (j: Job): string => (j.steps ?? []).map((s) => s.run ?? "").join("\n");

describe("the desktop jobs", () => {
  for (const id of ["e2e-desktop", "e2e-desktop-pr"]) {
    test(`${id} installs no browser`, () => {
      expect(JSON.stringify(job("ci.yml", id)).toLowerCase()).not.toContain("playwright");
    });

    test(`${id} drops restored bundles, builds, then runs the desktop tests`, () => {
      // The Cargo cache restores `target/`, so an earlier run's bundle could pass the check.
      const run = runLines(job("ci.yml", id));
      const clear = run.indexOf("rm -rf packages/ui/src-tauri/target/release/bundle");
      const build = run.indexOf("bunx tauri build");
      const check = run.indexOf("bun test packages/ui/test/e2e/");
      expect(clear).toBeGreaterThanOrEqual(0);
      expect(build).toBeGreaterThan(clear);
      expect(check).toBeGreaterThan(build);
    });

    test(`${id} drops every restored sidecar the Windows check reads beside the app`, () => {
      // The build never deletes a copy it no longer makes, so a dropped sidecar would still pass.
      const step = (job("ci.yml", id).steps ?? []).find((s) => s.name === "Clear stale bundles");
      const listed = /rm -f packages\/ui\/src-tauri\/target\/release\/\{(.*)\}/.exec(
        step?.run ?? "",
      );
      expect(listed?.[1]?.split(",").sort()).toEqual(sidecarNames("win32").sort());
    });
  }

  test("the labelled PR job runs when the Rust job was skipped", () => {
    const condition = job("ci.yml", "e2e-desktop-pr").if ?? "";
    expect(condition).toContain("!cancelled()");
    expect(condition).toContain("needs.filter.result == 'success'");
    expect(condition).toContain("needs.pr-quality-ts.result == 'success'");
    expect(condition).toContain("needs.pr-quality-rust.result == 'success'");
    expect(condition).toContain("needs.pr-quality-rust.result == 'skipped'");
    expect(condition).toContain("'ci:e2e-desktop'");
  });
});

describe("the UI's vitest run on macOS and Windows", () => {
  const vitest = (j: Job): readonly Step[] =>
    (j.steps ?? []).filter((s) => (s.run ?? "").includes("bunx vitest run"));

  test("is in the static job, not in the longest one", () => {
    expect(vitest(job("_test-suite.yml", "unit-coverage"))).toEqual([]);
    const steps = vitest(job("_test-suite.yml", "static"));
    expect(steps.map((s) => s.if)).toEqual(["runner.os != 'Linux'"]);
  });

  test("comes last, so that a failing UI test hides no other result of that job", () => {
    const steps = job("_test-suite.yml", "static").steps ?? [];
    expect(steps.at(-1)?.run).toContain("bunx vitest run");
  });

  test("has the fast temporary folder on Windows, set before the first step that uses it", () => {
    const steps = job("_test-suite.yml", "static").steps ?? [];
    const temp = steps.findIndex((s) => s.run === "./scripts/ci/setup-windows-temp.ps1");
    const install = steps.findIndex((s) => s.uses === "./.github/actions/setup-nimbus-ci");
    expect(steps[temp]?.if).toBe("runner.os == 'Windows'");
    expect(temp).toBeLessThan(install);
  });
});

describe("the Codecov upload", () => {
  test("sends the two merged reports from Linux, and nothing it finds by name", () => {
    const upload = (job("_test-suite.yml", "unit-coverage").steps ?? []).find((s) =>
      s.uses?.startsWith("codecov/codecov-action"),
    );
    expect(upload?.if).toBe("runner.os == 'Linux'");
    expect(upload?.with?.["files"]).toBe("coverage/lcov.info,packages/ui/coverage/lcov.info");
    expect(String(upload?.with?.["disable_search"])).toBe("true");
  });
});

describe("caches", () => {
  test("a toolchain change gives the Cargo cache a new key, saving and restoring alike", () => {
    const keys = actionSteps("setup-rust-tauri")
      .filter((s) => s.uses?.startsWith("actions/cache"))
      .map((s) => s.with?.["key"]);
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      expect(key).toBe(
        `\${{ runner.os }}-cargo-\${{ hashFiles('rust-toolchain.toml', 'packages/ui/src-tauri/Cargo.lock') }}`,
      );
    }
  });

  test("the download cache is restored only when node_modules was not an exact hit", () => {
    const steps = actionSteps("setup-nimbus-ci");
    const modules = steps.findIndex((s) => s.name === "Cache node_modules");
    const downloads = steps.findIndex((s) => s.name === "Cache Bun package download cache");
    expect(modules).toBeGreaterThanOrEqual(0);
    expect(downloads).toBeGreaterThan(modules);
    expect(steps[modules]?.id).toBe("node-modules");
    expect(steps[modules]?.if).toBe("runner.os != 'Windows'");
    // Windows skips the node_modules step, so its output is empty there and the cache is restored.
    expect(steps[downloads]?.if).toBe("steps.node-modules.outputs.cache-hit != 'true'");
  });

  test("a closed pull request's caches are deleted, with no checkout and one permission", () => {
    const cleanup = workflow("cache-cleanup.yml");
    expect(cleanup.on).toEqual({ pull_request: { types: ["closed"] } });
    expect(cleanup.permissions).toEqual({});
    const only = job("cache-cleanup.yml", "delete");
    expect(only.if).toBe("github.event.pull_request.head.repo.full_name == github.repository");
    expect(only.permissions).toEqual({ actions: "write" });
    expect(only["timeout-minutes"]).toBe(5);
    expect((only.steps ?? []).some((s) => s.uses?.startsWith("actions/checkout"))).toBe(false);
    const run = runLines(only);
    expect(run).toContain('gh cache list --repo "$REPO" --ref "refs/pull/$PR_NUMBER/merge"');
    expect(run).toContain("gh cache delete");
    // Event values reach the script through `env`, never as text pasted into it.
    expect(run).not.toContain("${{");
  });
});

describe("the PR cross-platform legs", () => {
  test("typecheck on the first shard of each OS only", () => {
    const step = (job("ci.yml", "pr-quality-cross-platform").steps ?? []).find((s) =>
      (s.run ?? "").includes("typecheck:no-docs"),
    );
    expect(step?.if).toBe(
      "needs.filter.outputs.code-changed == 'true' && startsWith(matrix.shard, '1/')",
    );
  });
});

describe("the checks that read documents", () => {
  const CHECKS = [
    "bun run audit:doc-refs",
    "bun run audit:status-drift",
    "bun run audit:changelog",
    "bun test scripts/structure-audit",
  ];

  test("run in the job that a documentation-only pull request does not skip", () => {
    const structure = runLines(job("_structure.yml", "structure"));
    for (const check of CHECKS) expect(structure).toContain(check);
    expect(job("ci.yml", "pr-quality-structure").if).toBe("github.event_name == 'pull_request'");
  });

  test("do not run a second time in the suite's static job", () => {
    const rest = runLines(job("_test-suite.yml", "static"));
    for (const check of CHECKS) expect(rest).not.toContain(check);
  });
});

describe("the alerts for a red `main` and for a red weekly check", () => {
  const ALERTS: ReadonlyArray<readonly [string, string]> = [
    ["ci.yml", "ci-health-main"],
    ["ci.yml", "ci-health-desktop"],
    ["security.yml", "main-health-alert"],
    ["org-drift-sweep.yml", "weekly-health"],
  ];

  test.each(ALERTS)("%s %s says nothing about a run that somebody cancelled", (file, id) => {
    const condition = job(file, id).if ?? "";
    expect(condition).toStartWith("!cancelled() && ");
    expect(condition).not.toContain("always()");
    expect(condition).toContain("github.ref == 'refs/heads/main'");
  });

  test("every job of a push is watched by one of the two in ci.yml", () => {
    const { jobs = {} } = workflow("ci.yml");
    const onPush = Object.keys(jobs).filter(
      (id) => !id.startsWith("ci-health-") && !(jobs[id]?.if ?? "").includes("'pull_request'"),
    );
    const watched = new Set([
      ...(job("ci.yml", "ci-health-main").needs ?? []),
      ...(job("ci.yml", "ci-health-desktop").needs ?? []),
    ]);
    expect([...watched].sort()).toEqual(onPush.sort());
  });

  test("every other job of the weekly check is watched", () => {
    const { jobs = {} } = workflow("org-drift-sweep.yml");
    const others = Object.keys(jobs).filter((id) => id !== "weekly-health");
    expect([...(job("org-drift-sweep.yml", "weekly-health").needs ?? [])].sort()).toEqual(
      others.sort(),
    );
  });

  test.each([
    ["main", "ci.yml", "ci-health-main"],
    ["desktop", "ci.yml", "ci-health-desktop"],
    ["weekly", "org-drift-sweep.yml", "weekly-health"],
  ])("the watch %s gets the results of its jobs", (watch, file, id) => {
    const alert = job(file, id);
    expect(alert.permissions).toEqual({ contents: "read", issues: "write" });
    const step = alert.steps?.at(-1);
    expect(step?.run).toBe(`bun scripts/ci/report-ci-health.ts ${watch}`);
    expect(step?.env?.["NEEDS"]).toBe(`\${{ toJSON(needs) }}`);
  });
});

describe("the weekly check of the action pins", () => {
  test("takes its repositories from GitHub, not from a list by hand", () => {
    const pins = job("org-drift-sweep.yml", "sha-pins");
    expect(pins.needs).toEqual(["repos"]);
    expect(pins.strategy?.matrix).toEqual({
      repo: `\${{ fromJSON(needs.repos.outputs.names) }}`,
    });
    expect(runLines(job("org-drift-sweep.yml", "repos"))).toContain("orgs/nimbus-agent/repos");
  });
});

describe("the weekly check of the branch rules", () => {
  test("its token can read every repository on the declared list, and no other", () => {
    const declared = JSON.parse(read("rulesets/general-branch.json")) as { repos: string[] };
    const mint = job("org-drift-sweep.yml", "ruleset-drift").steps?.find(
      (s) => s.id === "apptoken",
    );
    expect((mint?.with?.["repositories"] ?? "").split(",").sort()).toEqual(
      [...declared.repos].sort(),
    );
  });
});
