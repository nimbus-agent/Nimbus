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
  readonly concurrency?: { readonly group?: string; readonly "cancel-in-progress"?: boolean };
  readonly steps?: readonly Step[];
  readonly "timeout-minutes"?: number;
}
interface Workflow {
  readonly on?: unknown;
  readonly jobs: Record<string, Job & { readonly env?: unknown }>;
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
    expect(at("Only the latest stable release")).toBeGreaterThan(-1);
    expect(at("Only the latest stable release")).toBeLessThan(at("Checkout main"));
  });

  test("builds from main, verifies the signature before writing, and builds before opening the PR", () => {
    expect(steps.find((s) => s.name === "Checkout main")?.with?.["ref"]).toBe("main");
    const gen =
      steps.find((s) => s.name === "Write nix/release.json from the verified SHA256SUMS")?.run ??
      "";
    expect(gen.indexOf("verify-sums-gpg.sh out/SHA256SUMS out/SHA256SUMS.asc")).toBeGreaterThan(-1);
    expect(gen.indexOf("verify-sums-gpg.sh")).toBeLessThan(gen.indexOf("nix-release-json.ts"));
    const build = at("The flake builds and runs");
    expect(build).toBeGreaterThan(-1);
    expect(steps[build]?.run).toBe("bash scripts/ci/check-nix-flake.sh");
    expect(build).toBeLessThan(at("Mint release-bot token"));
    expect(build).toBeLessThan(at("Open the signed release-bot PR"));
  });

  test("an older release can never move the flake back: one run at a time, checked again at publish", () => {
    const job = wf.jobs["nix"];
    expect(job?.concurrency).toEqual({ group: "nix-flake-release", "cancel-in-progress": false });
    const pr =
      steps.find((s) => s.name === "Open the signed release-bot PR (auto-merge)")?.run ?? "";
    const latest = pr.indexOf('if [ "$latest" != "$TAG" ]; then');
    const newer = pr.indexOf("sort -V | tail -n 1");
    const close = pr.indexOf('gh pr close "$number"');
    const commit = pr.indexOf("bun scripts/release/signed-commit.ts");
    for (const i of [latest, newer, close]) {
      expect(i).toBeGreaterThan(-1);
      expect(i).toBeLessThan(commit);
    }
    expect(pr).toContain('if [ "$on_main" = "${TAG#v}" ] || [ "$newest" != "${TAG#v}" ]; then');
    expect(pr).toContain('select(.headRefName | startswith("release-bot/nix-"))');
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
    // The new PR's URL comes from `gh pr create` itself, not a second list call.
    expect(open).toContain('pr="$(gh pr create');
    const ci = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    expect(ci).toContain("startsWith(github.event.pull_request.head.ref, 'release-bot/nix-')");
    expect(ci).toContain('case "$HEAD_REF" in release-bot/nix-*) kind=nix ;; esac');
    expect(ci).toContain('--kind "$kind"');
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

  test("requires the committed lock file, then runs the shared check", () => {
    expect(all).toContain("if [ ! -f flake.lock ]; then");
    expect(steps.some((s) => s.run === "bash scripts/ci/check-nix-flake.sh")).toBe(true);
  });

  test("runs on a change to either Nix CI script", () => {
    const on = wf.on as { pull_request: { paths: string[] } };
    expect(on.pull_request.paths).toContain("scripts/ci/install-nix.sh");
    expect(on.pull_request.paths).toContain("scripts/ci/check-nix-flake.sh");
  });
});

describe("scripts/ci/check-nix-flake.sh", () => {
  const script = readFileSync(join(REPO_ROOT, "scripts", "ci", "check-nix-flake.sh"), "utf8");
  const order = (needles: string[]) => {
    const at = needles.map((n) => script.indexOf(n));
    expect(at.every((i) => i > -1)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  };

  test("checks and builds with the committed lock, then the CLI version, then the gateway", () => {
    order([
      "nix flake check --no-update-lock-file",
      "nix build .#nimbus --no-update-lock-file",
      'want="$(jq -r .version nix/release.json)"',
      "./result/bin/nimbus --version",
      "nix run .#nimbus --no-update-lock-file -- --version",
      '*"$want"*) ;;',
      "gnome-keyring-daemon --unlock --components=secrets",
      '"$st" store --label=nimbus-nix-check',
      "./result/bin/nimbus start --no-wizard",
      "./result/bin/nimbus status --json",
      'if [[ "$ok" != yes ]]; then',
    ]);
  });

  test("on Linux the gateway runs against a keyring, with the flake's secret-tool, not the host's", () => {
    expect(script).toContain("gnome-keyring-daemon --unlock --components=secrets");
    expect(script).toContain("secret-tool is already on this runner");
    expect(script).not.toMatch(/apt-get install[^\n]*libsecret-tools/);
    const pkg = readFileSync(join(REPO_ROOT, "nix", "package.nix"), "utf8");
    expect(pkg).toContain('"--prefix PATH : ${lib.makeBinPath [ libsecret ]}"');
    expect(
      pkg.match(
        /makeWrapper \$out\/libexec\/nimbus\/[\w-]+ \$out\/bin\/[\w-]+ \$\{secretToolPath\}/g,
      ),
    ).toHaveLength(2);
  });

  test("a gateway that never answers fails the check", () => {
    // `nimbus status` exits 0 with no gateway at all, so only `--json`'s `running` counts, and a
    // failed `nimbus start` is never swallowed.
    expect(script).toContain(`jq -e '.running == true'`);
    expect(script).not.toMatch(/nimbus start[^\n]*\|\|\s*true/);
    expect(script).not.toMatch(/nimbus status >\/dev\/null/);
  });

  test("the token reaches Nix only, never the gateway it starts", () => {
    order([
      'export NIX_CONFIG="access-tokens',
      "unset NIX_GITHUB_TOKEN",
      "unset NIX_CONFIG",
      "nimbus start",
    ]);
    // No `| grep -q` under pipefail: an early exit would SIGPIPE `nix run`.
    expect(script).not.toMatch(/\|\s*grep -q/);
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
    const check = script.indexOf('if [ "$got" != "$INSTALLER_SHA256" ]');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(script.indexOf('sh "$work/install"'));
  });
});

test("Nix reads GitHub with the job's token, given only to the steps that run Nix", () => {
  for (const name of ["nix-flake.yml", "publish-package-managers.yml"]) {
    const doc = workflow(name);
    for (const [jobName, job] of Object.entries(doc.jobs)) {
      // No job-level env: the token would reach every step, the gateway run included.
      expect(`${jobName}:${JSON.stringify(job.env ?? null)}`).toBe(`${jobName}:null`);
    }
    const text = readFileSync(join(REPO_ROOT, ".github", "workflows", name), "utf8");
    expect(text).toContain("NIX_GITHUB_TOKEN: ${{ github.token }}");
  }
});
