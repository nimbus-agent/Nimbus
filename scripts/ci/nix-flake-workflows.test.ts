// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell `${…}` expansions read from the workflow, not JS templates.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * Phase 9 slice 7c-2. The flake's release moves only after the latest stable release, from a
 * GPG-verified SHA256SUMS, after the flake built and ran with it, through a signed bot PR; the
 * flake's own check proves the installed CLI is Nimbus at the version the file names.
 */

interface Step {
  readonly name?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly if?: string;
  readonly with?: Record<string, unknown>;
}
interface Job {
  readonly needs?: readonly string[];
  readonly steps?: readonly Step[];
  readonly "timeout-minutes"?: number;
}
interface Workflow {
  readonly jobs: Record<string, Job>;
}

function workflow(name: string): Workflow {
  return loadYaml(readFileSync(join(REPO_ROOT, ".github", "workflows", name), "utf8")) as Workflow;
}

describe("publish-package-managers.yml nix job", () => {
  const wf = workflow("publish-package-managers.yml");
  const steps = wf.jobs["nix"]?.steps ?? [];
  const at = (needle: string) =>
    steps.findIndex((s) => `${s.name ?? ""}\n${s.run ?? ""}`.includes(needle));

  test("guards on the latest stable tag before anything else", () => {
    const guard = steps.find((s) => s.name === "Only the latest stable release moves the flake");
    expect(guard?.run).toContain("^v[0-9]+\\.[0-9]+\\.[0-9]+$");
    expect(guard?.run).toContain('if [ "$latest" = "$TAG" ]');
    expect(at("Only the latest stable release")).toBeLessThan(at("Checkout main"));
  });

  test("builds from main, verifies the signature before writing, and builds before opening the PR", () => {
    expect(steps.find((s) => s.name === "Checkout main")?.with?.["ref"]).toBe("main");
    const gen =
      steps.find((s) => s.name === "Write nix/release.json from the verified SHA256SUMS")?.run ??
      "";
    expect(gen.indexOf("verify-sums-gpg.sh out/SHA256SUMS out/SHA256SUMS.asc")).toBeGreaterThan(-1);
    expect(gen.indexOf("verify-sums-gpg.sh")).toBeLessThan(gen.indexOf("nix-release-json.ts"));
    expect(at("The flake builds and runs")).toBeLessThan(at("Open the signed release-bot PR"));
  });

  test("the bot token reaches only the Nimbus repository", () => {
    const mint = steps.find((s) => s.name === "Mint release-bot token (Nimbus only)");
    expect(mint?.with?.["repositories"]).toBe("Nimbus");
    expect(mint?.with?.["permission-pull-requests"]).toBe("write");
  });

  test("the PR comes from release-bot/nix-*, the branch ci.yml lets skip the test jobs", () => {
    const open = steps.find((s) => s.name === "Open the signed release-bot PR (auto-merge)")?.run;
    expect(open).toContain('branch="release-bot/nix-${TAG#v}"');
    expect(open).toContain("signed-commit.ts");
    expect(open).toContain("--auto --squash");
    const ci = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    expect(ci).toContain("startsWith(github.event.pull_request.head.ref, 'release-bot/nix-')");
  });

  test("a failing nix job raises the publish alert, and a full success clears it", () => {
    expect(wf.jobs["alert-on-failure"]?.needs).toContain("nix");
    expect(wf.jobs["resolve-alert"]?.needs).toContain("nix");
  });
});

describe("nix-flake.yml", () => {
  const wf = workflow("nix-flake.yml");
  const steps = wf.jobs["flake"]?.steps ?? [];
  const all = steps.map((s) => s.run ?? "").join("\n");

  test("requires the committed lock file and the version nix/release.json names", () => {
    expect(all).toContain("--no-update-lock-file");
    expect(all).toContain("jq -r .version nix/release.json");
    expect(all).toContain('case "$got" in *"$want"*)');
  });

  test("starts the gateway it installed", () => {
    expect(all).toContain("./result/bin/nimbus start --no-wizard");
  });
});

describe("Nix is installed by the pinned, checksummed installer", () => {
  test("both workflows run scripts/ci/install-nix.sh and no third-party Nix action", () => {
    for (const name of ["nix-flake.yml", "publish-package-managers.yml"]) {
      const text = readFileSync(join(REPO_ROOT, ".github", "workflows", name), "utf8");
      expect(text).toContain("run: bash scripts/ci/install-nix.sh");
      expect(text).not.toContain("install-nix-action");
    }
    const script = readFileSync(join(REPO_ROOT, "scripts", "ci", "install-nix.sh"), "utf8");
    expect(script).toMatch(/INSTALLER_SHA256="[0-9a-f]{64}"/);
    expect(script.indexOf('if [ "$got" != "$INSTALLER_SHA256" ]')).toBeLessThan(
      script.indexOf('sh "$work/install"'),
    );
  });
});

test("every Nix job reads GitHub with the job's token, not the shared anonymous limit", () => {
  for (const name of ["nix-flake.yml", "publish-package-managers.yml"]) {
    const text = readFileSync(join(REPO_ROOT, ".github", "workflows", name), "utf8");
    expect(text).toContain('NIX_CONFIG: "access-tokens = github.com=${{ github.token }}"');
  }
});
