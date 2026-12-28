import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";
import { ROOT } from "./linux-repo-config.test-helpers.ts";

interface WorkflowStep {
  name: string;
  run: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every step of every job, flattened, with only the fields this test reads. */
function workflowSteps(doc: unknown): WorkflowStep[] {
  const jobs = isRecord(doc) && isRecord(doc["jobs"]) ? Object.values(doc["jobs"]) : [];
  const steps: WorkflowStep[] = [];
  for (const job of jobs) {
    const list = isRecord(job) && Array.isArray(job["steps"]) ? job["steps"] : [];
    for (const step of list) {
      if (!isRecord(step)) continue;
      steps.push({
        name: typeof step["name"] === "string" ? step["name"] : "",
        run: typeof step["run"] === "string" ? step["run"] : "",
      });
    }
  }
  return steps;
}

/**
 * Fail-closed like `parseWorkflow` in
 * `scripts/structure-audit/check-workflow-run-triggers.ts`: a syntax error is
 * reported as a finding rather than thrown out of module scope, so the failure
 * names the problem instead of aborting the whole test file.
 */
function parseWorkflowYaml(text: string): { steps: WorkflowStep[]; parseError: string | null } {
  try {
    return { steps: workflowSteps(loadYaml(text)), parseError: null };
  } catch (err) {
    return { steps: [], parseError: err instanceof Error ? err.message : String(err) };
  }
}

describe("publish-linux-repo.yml yum prune ordering", () => {
  const path = join(ROOT, ".github", "workflows", "publish-linux-repo.yml");
  const { steps, parseError } = parseWorkflowYaml(readFileSync(path, "utf8"));

  test("the workflow parses as YAML and exposes its steps", () => {
    expect(parseError).toBeNull();
    expect(steps.length).toBeGreaterThan(0);
  });

  test("exactly one step builds the yum metadata, and it also runs the prune", () => {
    const building = steps.filter((s) => s.run.includes("createrepo_c repo/yum"));
    expect(building).toHaveLength(1);
    expect(building[0]?.run).toContain("--prune-yum repo/yum");
  });

  test("the prune runs BEFORE createrepo_c, so repodata never references a deleted RPM", () => {
    // The whole point of the change: metadata is generated from the post-prune
    // directory listing. Reversing these two lines silently ships a broken
    // channel (repodata pointing at RPMs that are gone).
    const step = steps.find((s) => s.run.includes("createrepo_c repo/yum"));
    const script = step?.run ?? "";
    const prune = script.indexOf("--prune-yum repo/yum");
    const createrepo = script.indexOf("createrepo_c repo/yum");
    expect(prune).toBeGreaterThan(-1);
    expect(createrepo).toBeGreaterThan(prune);
    // ...and the RPM is staged before the prune, so it is in the listing the
    // plan sees (otherwise the "always keep the current release" rule is moot).
    expect(script.indexOf('cp "$RPM" repo/yum/')).toBeLessThan(prune);
  });

  test("no later step deletes from the yum tree after the metadata is built", () => {
    const buildIndex = steps.findIndex((s) => s.run.includes("createrepo_c repo/yum"));
    const after = steps.slice(buildIndex + 1);
    expect(after.length).toBeGreaterThan(0); // the sign + commit steps
    for (const step of after) {
      expect(step.run).not.toContain("--prune-yum");
      expect(step.run).not.toMatch(/\brm\b[^\n]*repo\/yum/);
    }
  });

  test("the repomd signature is produced after the metadata it signs", () => {
    const buildIndex = steps.findIndex((s) => s.run.includes("createrepo_c repo/yum"));
    const signIndex = steps.findIndex((s) => s.run.includes("repo/yum/repodata/repomd.xml"));
    expect(signIndex).toBeGreaterThan(buildIndex);
  });
});

/** The publish job's raw YAML: `if` and `concurrency` are what the deploy mode rests on. */
function publishJob(): { job: Record<string, unknown>; steps: Record<string, unknown>[] } {
  const path = join(ROOT, ".github", "workflows", "publish-linux-repo.yml");
  const doc = loadYaml(readFileSync(path, "utf8"));
  const jobs = isRecord(doc) && isRecord(doc["jobs"]) ? doc["jobs"] : {};
  const job = isRecord(jobs["publish-linux-repo"]) ? jobs["publish-linux-repo"] : {};
  const steps = Array.isArray(job["steps"]) ? job["steps"].filter(isRecord) : [];
  return { job, steps };
}

describe("publish-linux-repo.yml deploy modes", () => {
  const { job, steps } = publishJob();
  const named = (name: string) => steps.find((s) => s["name"] === name);
  const ACTIONS = "vars.NIMBUS_LINUX_REPO_DEPLOY == 'actions'";
  const NOT_ACTIONS = "vars.NIMBUS_LINUX_REPO_DEPLOY != 'actions'";

  test("with the variable unset, the Git path is the one that runs", () => {
    expect(named("Clone the linux-repo Pages repo")?.["if"]).toBe(NOT_ACTIONS);
    expect(named("Commit + push to linux-repo")?.["if"]).toBe(NOT_ACTIONS);
  });

  test("only the Actions path hands off, waits and prunes, and it never clones", () => {
    for (const name of [
      "Start from an empty tree",
      "Hand the tree to linux-repo",
      "Wait until Pages serves this release",
      "Prune old site releases",
    ]) {
      expect(named(name)?.["if"]).toBe(ACTIONS);
    }
  });

  test("a mistyped mode fails before anything is built", () => {
    const check = steps.findIndex((s) => s["name"] === "Check the deploy mode");
    const build = steps.findIndex((s) => String(s["run"] ?? "").includes("createrepo_c repo/yum"));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(build);
    expect(String(steps[check]?.["run"])).toContain("exit 1");
  });

  test("older RPMs are staged before the prune, so retention still decides what stays", () => {
    const script = String(
      steps.find((s) => String(s["run"] ?? "").includes("createrepo_c"))?.["run"],
    );
    const stage = script.indexOf("--stage-yum-rpms repo/yum");
    expect(stage).toBeGreaterThan(-1);
    expect(stage).toBeLessThan(script.indexOf("--prune-yum repo/yum"));
  });

  test("the handoff comes after signing, and the wait after the handoff", () => {
    const at = (name: string) => steps.findIndex((s) => s["name"] === name);
    expect(at("Hand the tree to linux-repo")).toBeGreaterThan(
      at("Sign apt Release + yum repomd (loopback gpg)"),
    );
    expect(at("Wait until Pages serves this release")).toBeGreaterThan(
      at("Hand the tree to linux-repo"),
    );
    expect(at("Prune old site releases")).toBeGreaterThan(
      at("Wait until Pages serves this release"),
    );
  });

  test("a failed wait fails the job: only pruning may fail quietly", () => {
    expect(named("Wait until Pages serves this release")?.["continue-on-error"]).toBeUndefined();
    expect(String(named("Wait until Pages serves this release")?.["run"])).toContain("exit 1");
    expect(named("Prune old site releases")?.["continue-on-error"]).toBe(true);
  });

  test("pruning never deletes this run's release, and orders by publish time", () => {
    const prune = String(named("Prune old site releases")?.["run"]);
    // createdAt is the tagged commit's date, identical for every site-* release.
    expect(prune).not.toContain("createdAt");
    expect(prune).toContain("sort_by(.publishedAt)");
    expect(prune).toContain("select(.tagName != env.SITE_TAG)");
    // This run's release plus the two newest others: three in all.
    expect(prune).toContain(".[2:]");
  });

  test("the wait reads this run's marker, not a version an earlier deploy may already serve", () => {
    const handoff = String(named("Hand the tree to linux-repo")?.["run"]);
    expect(handoff.indexOf("> repo/site-id.txt")).toBeGreaterThan(-1);
    expect(handoff.indexOf("> repo/site-id.txt")).toBeLessThan(handoff.indexOf("tar -C repo"));
    const wait = String(named("Wait until Pages serves this release")?.["run"]);
    expect(wait).toContain("/site-id.txt?");
    expect(wait).toContain('[ "$served" = "$SITE_TAG" ]');
    expect(wait).not.toContain("Version:");
  });

  test("one publish at a time across every tag", () => {
    const concurrency = job["concurrency"];
    expect(isRecord(concurrency) ? concurrency["group"] : undefined).toBe("publish-linux-repo");
  });
});
