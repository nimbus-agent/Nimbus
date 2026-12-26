// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions and shell `${VAR}` text read from the workflow, not JS templates.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * Phase 9 slice 7c-1: publish-desktop-channels.yml puts the desktop app in the Homebrew cask and
 * winget. These checks pin the order and gates a reordering would break silently: hashes only from
 * a GPG-verified SHA256SUMS-desktop, a token scoped to the tap, no second winget PR on a re-run.
 */

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, string | number | boolean>;
}
interface Job {
  readonly needs?: string | readonly string[];
  readonly if?: string;
  readonly permissions?: Record<string, string>;
  readonly "timeout-minutes"?: number;
  readonly steps?: readonly Step[];
}
interface Workflow {
  readonly on: Record<string, unknown>;
  readonly permissions: Record<string, string>;
  readonly concurrency: { group: string; "cancel-in-progress": boolean };
  readonly jobs: Record<string, Job>;
}

const wf = (name: string) => join(REPO_ROOT, ".github", "workflows", name);
const doc = loadYaml(readFileSync(wf("publish-desktop-channels.yml"), "utf8")) as Workflow;
const steps = (job: string): readonly Step[] => doc.jobs[job]?.steps ?? [];
const at = (job: string, needle: string): number =>
  steps(job).findIndex((s) => `${s.name ?? ""}\n${s.run ?? ""}`.includes(needle));

describe("trigger and hygiene", () => {
  test("dispatch only, with the tag and a yes/no notarized choice", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    const inputs = (
      doc.on["workflow_dispatch"] as {
        inputs: Record<string, { type: string; options?: string[] }>;
      }
    ).inputs;
    expect(Object.keys(inputs).sort()).toEqual(["notarized", "tag_name"]);
    expect(inputs["notarized"]?.type).toBe("choice");
    expect([...(inputs["notarized"]?.options ?? [])].sort()).toEqual(["no", "yes"]);
  });

  test("no workflow-level permission; every job has a timeout; one run per tag", () => {
    expect(doc.permissions).toEqual({});
    for (const [name, job] of Object.entries(doc.jobs)) {
      expect(`${name}:${job["timeout-minutes"] ?? "none"}`).not.toEndWith(":none");
    }
    expect(doc.concurrency.group).toBe("publish-desktop-channels-${{ inputs.tag_name }}");
    expect(doc.concurrency["cancel-in-progress"]).toBe(false);
  });

  test("inputs reach a shell only through env", () => {
    for (const job of Object.values(doc.jobs)) {
      for (const s of job.steps ?? []) expect(s.run ?? "").not.toContain("${{");
    }
  });
});

describe("manifests: verified hashes, generated once", () => {
  test("refuses a non-stable tag, verifies the signature, then generates", () => {
    const tag = at("manifests", "A stable tag only");
    const verify = at(
      "manifests",
      "bash scripts/release/verify-sums-gpg.sh in/SHA256SUMS-desktop in/SHA256SUMS-desktop.asc",
    );
    const gen = at("manifests", "bun scripts/release/desktop-channel-manifests.ts");
    expect(steps("manifests")[tag]?.run).toContain("^v[0-9]+\\.[0-9]+\\.[0-9]+$");
    expect(tag).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(tag);
    expect(gen).toBeGreaterThan(verify);
    expect(steps("manifests")[gen]?.run).toContain('--notarized "$NOTARIZED"');
  });

  test("the publish jobs use the generated files, never generate their own", () => {
    for (const job of ["cask", "winget"]) {
      expect(doc.jobs[job]?.needs).toBe("manifests");
      expect(at(job, "desktop-channel-manifests.ts")).toBe(-1);
    }
  });
});

describe("cask", () => {
  test("a release-bot token scoped to homebrew-tap, contents write only", () => {
    const token = steps("cask").find((s) => s.id === "app-token");
    expect(token?.with?.["repositories"]).toBe("homebrew-tap");
    expect(token?.with?.["permission-contents"]).toBe("write");
    expect(Object.keys(token?.with ?? {}).filter((k) => k.startsWith("permission-"))).toEqual([
      "permission-contents",
    ]);
  });

  test("a signed commit of Casks/nimbus-desktop.rb", () => {
    expect(steps("cask")[at("cask", "signed-commit.ts")]?.run).toContain(
      '--add "Casks/nimbus-desktop.rb=out/nimbus-desktop.rb"',
    );
  });

  test("cask-verify audits, installs the tag's version, removes only the app's links, refuses over the formula", () => {
    expect(doc.jobs["cask-verify"]?.needs).toBe("cask");
    const run = steps("cask-verify")
      .map((s) => s.run ?? "")
      .join("\n");
    const order = [
      "brew trust --cask nimbus-agent/tap/nimbus-desktop",
      "brew audit --cask --strict nimbus-agent/tap/nimbus-desktop",
      "brew install --cask nimbus-agent/tap/nimbus-desktop",
      '"$got" != "${TAG#v}"',
      "brew uninstall --cask",
      'if [ ! -L "$HOME/.local/bin/not-nimbus" ]',
      'mkdir -p "$prefix/opt/nimbus"',
      'grep -F "The nimbus formula is installed" refused.log',
    ].map((needle) => run.indexOf(needle));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("winget", () => {
  const gated = [
    "Check the setup exe against the manifest",
    "Sync the winget-pkgs fork with upstream",
    "Bootstrap wingetcreate (pinned + checksum-verified)",
    "Submit the manifests",
  ];

  test("the PAT is required, then an open PR for this version ends the job before anything else", () => {
    const req = at("winget", "Require WINGET_PAT");
    const open = at("winget", "Already submitted?");
    expect(req).toBeGreaterThan(-1);
    expect(open).toBeGreaterThan(req);
    expect(steps("winget")[open]?.run).toContain(
      'in:title `"NimbusAgent.NimbusDesktop version $version`"',
    );
    for (const name of gated) {
      const i = at("winget", name);
      expect(i).toBeGreaterThan(open);
      expect(steps("winget")[i]?.if).toBe("steps.open.outputs.submitted == 'false'");
    }
  });

  test("while winget-pkgs does not have the package, one waiting PR of any version ends the job too", () => {
    const run = steps("winget")[at("winget", "Already submitted?")]?.run ?? "";
    const order = [
      // 1. the same version, as before
      'in:title `"NimbusAgent.NimbusDesktop version $version`"',
      // 2. is the package accepted? The listing must show the headless package or the step stops.
      "gh api repos/microsoft/winget-pkgs/contents/manifests/n/NimbusAgent --jq '.[].name'",
      "if ($packages -notcontains 'Nimbus') { throw",
      "if ($packages -contains 'NimbusDesktop') {",
      // 3. only for a package winget-pkgs does not have: any version's open pull request
      'in:title `"NimbusAgent.NimbusDesktop version`""',
      "if ($waiting.Count -gt 0) {",
    ].map((needle) => run.indexOf(needle));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Every `gh` call is followed by its own exit-code check: a failed lookup never reads as "none".
    expect(run.match(/gh api /g)?.length).toBe(3);
    expect(run.match(/if \(\$LASTEXITCODE -ne 0\) \{ throw /g)?.length).toBe(3);
    // An accepted package leaves the step with submitted=false before the any-version search.
    const accepted = run.slice(order[3], order[4]);
    expect(accepted).toContain('"submitted=false" >> $env:GITHUB_OUTPUT');
    expect(accepted).toContain("exit 0");
    // Four ways out: same version open, package accepted, another version waiting, nothing open.
    expect(run.match(/"submitted=true" >> \$env:GITHUB_OUTPUT/g)?.length).toBe(2);
    expect(run.match(/"submitted=false" >> \$env:GITHUB_OUTPUT/g)?.length).toBe(2);
  });

  test("the exe is checked before the submit, which sends the generated directory", () => {
    const check = at("winget", "Check the setup exe against the manifest");
    const submit = at("winget", "Submit the manifests");
    expect(check).toBeLessThan(submit);
    expect(steps("winget")[submit]?.run).toContain(
      './wingetcreate.exe submit --token $env:WINGET_PAT "out/winget/NimbusAgent.NimbusDesktop/$version"',
    );
  });

  test("the wingetcreate pin and the fork sync live in one script each, used by both workflows", () => {
    // The headless job checks out the TAG, so it runs the scripts from the workflow's commit.
    const where: Record<string, string> = {
      "publish-desktop-channels.yml": "./scripts/release/",
      "publish-package-managers.yml": "./.workflow-scripts/scripts/release/",
    };
    for (const [name, dir] of Object.entries(where)) {
      const text = readFileSync(wf(name), "utf8");
      expect(text).toContain(`run: ${dir}winget-bootstrap.ps1`);
      expect(text).toContain(`run: ${dir}winget-sync-fork.ps1`);
      expect(text).not.toContain("winget-create/releases/download");
      expect(text).not.toContain("merge-upstream");
    }
    const ppm = loadYaml(readFileSync(wf("publish-package-managers.yml"), "utf8")) as Workflow;
    const sparse = ppm.jobs["winget"]?.steps?.find((s) => s.with?.["path"] === ".workflow-scripts");
    expect(sparse?.with?.["ref"]).toBe("${{ github.sha }}");
    expect(sparse?.with?.["sparse-checkout"]).toBe("scripts/release");
    const boot = readFileSync(
      join(REPO_ROOT, "scripts", "release", "winget-bootstrap.ps1"),
      "utf8",
    );
    expect(boot).toContain("https://github.com/microsoft/winget-create/releases/download/");
    expect(boot).toMatch(/\$wcSha256 = "[0-9a-f]{64}"/);
  });
});

describe("alerts", () => {
  test("both alert jobs need every publish job", () => {
    for (const job of ["alert-on-failure", "resolve-alert"]) {
      expect([...((doc.jobs[job]?.needs as string[]) ?? [])].sort()).toEqual(
        ["cask", "cask-verify", "manifests", "winget"].sort(),
      );
    }
    expect(doc.jobs["alert-on-failure"]?.if).toBe("${{ failure() }}");
    expect(doc.jobs["resolve-alert"]?.if).toBe("${{ success() }}");
  });
});
