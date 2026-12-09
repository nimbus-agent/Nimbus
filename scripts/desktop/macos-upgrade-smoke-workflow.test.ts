// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions and shell `${VAR}` text read from the workflow, not JS templates.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { jobsWithoutTimeout } from "../audit/workflow-lint.ts";

/**
 * The PR workflow that runs `scripts/desktop/macos-upgrade-smoke.sh` on both macOS arches (Phase 9
 * slice 3d). The script itself is pinned by `macos-upgrade-smoke.test.ts`; the release-desktop.yml
 * step by `scripts/ci/release-desktop-workflow.test.ts`.
 */

const REPO = join(import.meta.dir, "..", "..");
const WORKFLOWS = join(REPO, ".github", "workflows");

interface Step {
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly "working-directory"?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, string | boolean>;
}
interface Job {
  readonly "runs-on"?: string;
  readonly "timeout-minutes"?: number;
  readonly permissions?: Record<string, string>;
  readonly strategy?: {
    readonly "fail-fast"?: boolean;
    readonly matrix?: { readonly include?: ReadonlyArray<Record<string, string>> };
  };
  readonly env?: Record<string, string>;
  readonly steps?: readonly Step[];
}
interface Workflow {
  readonly on: Record<string, unknown>;
  readonly permissions?: unknown;
  readonly jobs: Record<string, Job>;
}

function workflow(name: string): { text: string; doc: Workflow } {
  const path = join(WORKFLOWS, name);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "on: {}\njobs: {}\n";
  return { text, doc: loadYaml(text) as Workflow };
}

const smoke = workflow("desktop-macos-upgrade-smoke.yml");
const desktop = workflow("release-desktop.yml");
const SMOKE_RUN = "scripts/desktop/macos-upgrade-smoke.sh";

describe("desktop-macos-upgrade-smoke.yml", () => {
  const job = smoke.doc.jobs["upgrade-smoke"];
  const steps = job?.steps ?? [];
  const at = (needle: string): number => steps.findIndex((s) => s.run?.includes(needle));

  test("runs by hand and on a PR touching the first-launch step, the installers or the smoke", () => {
    expect(smoke.doc.on["workflow_dispatch"]).toBeNull();
    const pr = smoke.doc.on["pull_request"] as { paths?: string[] };
    expect(pr.paths).toEqual([
      "packages/ui/src-tauri/src/cli_link*.rs",
      "packages/ui/src-tauri/src/first_launch*.rs",
      "packages/ui/src-tauri/src/lib.rs",
      "packages/ui/src-tauri/src/supervisor_run.rs",
      "packages/ui/src-tauri/src/sidecar.rs",
      "packages/ui/src-tauri/src/autostart.rs",
      "packages/ui/src-tauri/src/window_life.rs",
      "packages/ui/src-tauri/src/supervisor_cli.rs",
      "packages/ui/src-tauri/Cargo.toml",
      "packages/ui/src-tauri/tauri.conf.json",
      "packages/ui/src-tauri/tauri.macos.conf.json",
      "packages/gateway/src/platform/sidecar-dirs.ts",
      "scripts/desktop/stage-desktop-sidecars.ts",
      "scripts/desktop/stage-desktop-dev.ts",
      "scripts/install/unix/install.sh",
      "scripts/package-macos-installer.sh",
      "scripts/macos/**",
      "scripts/desktop/macos-upgrade-smoke.sh",
      "scripts/desktop/macos-upgrade-smoke-lib.sh",
      ".github/actions/setup-rust-tauri/**",
      ".github/workflows/desktop-macos-upgrade-smoke.yml",
    ]);
  });

  test("one job on both macOS runners, a 90-minute timeout, fail-fast off, read-only contents", () => {
    expect(Object.keys(smoke.doc.jobs)).toEqual(["upgrade-smoke"]);
    expect(job?.["runs-on"]).toBe("${{ matrix.runner }}");
    expect(job?.["timeout-minutes"]).toBe(90);
    expect(jobsWithoutTimeout(smoke.text)).toEqual([]);
    expect(smoke.doc.permissions).toEqual({});
    expect(job?.permissions).toEqual({ contents: "read" });
    expect(job?.strategy?.["fail-fast"]).toBe(false);
    expect(job?.strategy?.matrix?.include).toEqual([
      { runner: "macos-15-intel", triple: "x86_64-apple-darwin", arch: "x64" },
      { runner: "macos-15", triple: "aarch64-apple-darwin", arch: "arm64" },
    ]);
    expect(job?.env).toEqual({ TRIPLE: "${{ matrix.triple }}", ARCH: "${{ matrix.arch }}" });
  });

  test("checks out the triggering ref without persisting credentials", () => {
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@") === true);
    expect(checkout?.with).toEqual({ "persist-credentials": false });
  });

  test("downloads the latest release's headless .pkg and tarball, stages --dev, builds app+dmg, smokes", () => {
    const download = at("gh release download");
    const stage = at("bun run desktop:stage -- --dev");
    const verify = at("bun run desktop:stage -- --verify");
    const clear = at("rm -rf");
    const build = at("bunx tauri build");
    const fake = at(`${SMOKE_RUN} fake-pkg`);
    const run = at(`${SMOKE_RUN} run`);
    expect(download).toBeGreaterThanOrEqual(0);
    expect(stage).toBeGreaterThan(download);
    expect(verify).toBeGreaterThan(stage);
    expect(clear).toBeGreaterThan(verify);
    expect(build).toBeGreaterThan(clear);
    expect(fake).toBeGreaterThan(build);
    expect(run).toBeGreaterThan(fake);
    const dl = steps[download];
    expect(dl?.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
    expect(dl?.run).toContain(
      'gh release download "$TAG" --repo "$GITHUB_REPOSITORY" --pattern "nimbus-headless-macos-${ARCH}.pkg" --pattern "nimbus-headless-macos-${ARCH}.tar.gz" --dir dist/smoke-headless',
    );
    expect(dl?.run).toContain('echo "tag=$TAG" >> "$GITHUB_OUTPUT"');
    const b = steps[build];
    expect(b?.["working-directory"]).toBe("packages/ui");
    expect(b?.run).toBe('bunx tauri build --bundles app,dmg --target "$TRIPLE"');
    expect(steps[fake]?.run).toContain(
      `bash ${SMOKE_RUN} fake-pkg --staged-dir packages/ui/src-tauri/binaries --triple "$TRIPLE" --version 99.0.0 --out dist/smoke-fake-headless`,
    );
    const r = steps[run]?.run ?? "";
    // The --dev binaries are this branch's: the CLI's version is the root package.json's.
    expect(r).toContain('CLI_VERSION="$(jq -er .version package.json)"');
    expect(r).toContain('VERSION="$(jq -er .version packages/ui/src-tauri/tauri.conf.json)"');
    expect(r).toContain('--headless-version "${TAG#v}"');
    expect(r).toContain(
      '--fake-newer-pkg "$(one dist/smoke-fake-headless/nimbus-headless-fake-99.0.0.pkg)"',
    );
    expect(steps[run]?.env?.["TAG"]).toBe("${{ steps.release.outputs.tag }}");
  });

  test("pins every action to a SHA release-desktop.yml already uses", () => {
    const pinned = new Set(
      [...desktop.text.matchAll(/uses:\s*(\S+@[0-9a-f]{40})/g)].map((m) => m[1]),
    );
    const used = [...smoke.text.matchAll(/uses:\s*(\S+)/g)]
      .map((m) => m[1] ?? "")
      .filter((u) => !u.startsWith("./"));
    expect(used.length).toBeGreaterThan(0);
    for (const u of used) expect(pinned.has(u)).toBe(true);
  });
});
