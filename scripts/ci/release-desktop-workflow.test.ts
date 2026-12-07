// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions and shell `${VAR}` text read from the workflow, not JS templates.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { jobsWithoutTimeout } from "../audit/workflow-lint.ts";
import { CREDENTIAL_REGISTRY } from "../release/credential-registry.ts";
import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * `release-desktop.yml` builds the unsigned desktop app on the four release targets from the
 * Release run's own gateway and CLI, and uploads workflow artifacts only (Phase 9 slice 1). These
 * checks pin the parts a typo would break silently: the artifact names it downloads, the runners it
 * builds on, the tag it checks out, and the order stage → build.
 */

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly shell?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, string | number | boolean>;
}
interface MatrixTarget {
  readonly runner?: string;
  readonly artifact?: string;
  readonly artifact_target?: string;
  readonly triple?: string;
}
interface Job {
  readonly if?: string;
  readonly needs?: string | readonly string[];
  readonly permissions?: Record<string, string>;
  readonly "timeout-minutes"?: number;
  readonly env?: Record<string, string>;
  readonly outputs?: Record<string, string>;
  readonly strategy?: { readonly matrix?: { readonly target?: readonly MatrixTarget[] } };
  readonly steps?: readonly Step[];
}
interface Workflow {
  readonly on: Record<string, unknown>;
  readonly jobs: Record<string, Job>;
}

const WORKFLOWS = join(REPO_ROOT, ".github", "workflows");
const DESKTOP_PATH = join(WORKFLOWS, "release-desktop.yml");

function readWorkflow(path: string): { text: string; doc: Workflow } {
  const text = readFileSync(path, "utf8");
  return { text, doc: loadYaml(text) as Workflow };
}

const release = readWorkflow(join(WORKFLOWS, "release.yml"));
const desktop = existsSync(DESKTOP_PATH)
  ? readWorkflow(DESKTOP_PATH)
  : { text: "", doc: { on: {}, jobs: {} } as Workflow };

function job(wf: Workflow, name: string): Job {
  const found = wf.jobs[name];
  if (found === undefined) throw new Error(`job ${name} is missing`);
  return found;
}

function targets(wf: Workflow, name: string): readonly MatrixTarget[] {
  return job(wf, name).strategy?.matrix?.target ?? [];
}

function steps(wf: Workflow, name: string): readonly Step[] {
  return job(wf, name).steps ?? [];
}

const BUILD = "build-desktop";

/** Whether `text` reads `secrets.<name>` in any `${{ }}` expression, whatever its spacing. */
function readsSecret(text: string, name: string): boolean {
  return new RegExp(String.raw`\$\{\{[^}]*\bsecrets\.` + name + String.raw`\b[^}]*\}\}`).test(text);
}
const TAG_EXPR = "${{ needs.resolve-tag.outputs.tag }}";

describe("release-desktop.yml", () => {
  test("exists", () => {
    expect(existsSync(DESKTOP_PATH)).toBe(true);
  });

  test("runs when Release completes, and by hand for a named tag", () => {
    expect(desktop.doc.on["workflow_run"]).toEqual({
      workflows: ["Release"],
      types: ["completed"],
    });
    const dispatch = desktop.doc.on["workflow_dispatch"] as {
      inputs?: { tag_name?: { required?: boolean } };
    };
    expect(dispatch?.inputs?.tag_name?.required).toBe(true);
  });

  test("every job has timeout-minutes", () => {
    expect(Object.keys(desktop.doc.jobs).length).toBeGreaterThan(0);
    expect(jobsWithoutTimeout(desktop.text)).toEqual([]);
  });

  test("resolve-tag gates on a successful push-triggered Release and validates the tag", () => {
    const resolve = job(desktop.doc, "resolve-tag");
    expect(resolve["timeout-minutes"]).toBe(5);
    expect(resolve.permissions).toEqual({});
    expect(resolve.if).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(resolve.if).toContain("github.event.workflow_run.event == 'push'");
    const validate = steps(desktop.doc, "resolve-tag").find((s) =>
      s.run?.includes("GITHUB_OUTPUT"),
    );
    expect(validate?.env?.["TAG"]).toBe(
      "${{ github.event.workflow_run.head_branch || inputs.tag_name }}",
    );
    expect(validate?.run).toContain("^v[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$");
    expect(resolve.outputs?.["tag"]).toBeDefined();
  });

  test("no run body expands event data or inputs", () => {
    const unsafe = /\$\{\{[^}]*(head_branch|inputs\.|github\.event)[^}]*\}\}/;
    for (const [name, j] of Object.entries(desktop.doc.jobs)) {
      for (const s of j.steps ?? []) {
        if (s.run !== undefined && unsafe.test(s.run)) {
          throw new Error(`${name} / ${s.name ?? "?"}: event data inside run:`);
        }
      }
    }
  });

  test("builds on exactly build-gateway's runners", () => {
    const want = targets(release.doc, "build-gateway").map((t) => t.runner);
    expect(targets(desktop.doc, BUILD).map((t) => t.runner)).toEqual(want);
  });

  test("each leg names its artifact target and Rust triple explicitly", () => {
    expect(targets(desktop.doc, BUILD).map((t) => [t.runner, t.artifact_target, t.triple])).toEqual(
      [
        ["ubuntu-24.04", "linux-x64", "x86_64-unknown-linux-gnu"],
        ["macos-15-intel", "macos-x64", "x86_64-apple-darwin"],
        ["macos-15", "macos-arm64", "aarch64-apple-darwin"],
        ["windows-2025", "windows-x64", "x86_64-pc-windows-msvc"],
      ],
    );
  });

  test("downloads exactly the gateway and CLI artifacts release.yml uploads", () => {
    const downloads = steps(desktop.doc, BUILD).filter(
      (s) => s.uses?.startsWith("actions/download-artifact@") === true,
    );
    expect(downloads.length).toBe(2);
    const names = new Set<string>();
    for (const d of downloads) {
      expect(d.if).toContain("workflow_run");
      expect(d.with?.["run-id"]).toBe("${{ github.event.workflow_run.id }}");
      expect(d.with?.["github-token"]).toBe("${{ github.token }}");
      for (const t of targets(desktop.doc, BUILD)) {
        names.add(
          String(d.with?.["name"]).replace(
            "${{ matrix.target.artifact_target }}",
            t.artifact_target ?? "",
          ),
        );
      }
    }
    const want = new Set(
      [...targets(release.doc, "build-gateway"), ...targets(release.doc, "build-cli")].map(
        (t) => t.artifact,
      ),
    );
    expect([...names].sort()).toEqual([...want].sort() as string[]);
  });

  test("a dispatch run downloads only archive names release.yml and the Linux packager produce", () => {
    const dl = steps(desktop.doc, BUILD).find((s) => s.run?.includes("gh release download"));
    expect(dl?.if).toContain("workflow_dispatch");
    expect(dl?.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
    const run = dl?.run ?? "";
    for (const name of [
      "nimbus-headless-macos-x64.tar.gz",
      "nimbus-headless-macos-arm64.tar.gz",
      "nimbus-headless-windows-x64.zip",
    ]) {
      expect(run).toContain(name);
      expect(release.text).toContain(name);
    }
    expect(run).toContain("nimbus-headless-linux-amd64-v${VERSION}.tar.gz");
    const packager = readFileSync(
      join(REPO_ROOT, "scripts", "package-linux-installers.ts"),
      "utf8",
    );
    expect(packager).toContain("nimbus-headless-linux-amd64-v${version}.tar.gz");
  });

  test("checks out the resolved tag without persisting credentials", () => {
    const checkout = steps(desktop.doc, BUILD).find(
      (s) => s.uses?.startsWith("actions/checkout@") === true,
    );
    expect(checkout?.with?.["ref"]).toBe(`refs/tags/${TAG_EXPR}`);
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(job(desktop.doc, BUILD).needs).toContain("resolve-tag");
  });

  test("stages and verifies the sidecars before tauri build", () => {
    const all = steps(desktop.doc, BUILD);
    const stage = all.findIndex((s) => s.run?.includes("bun run desktop:stage -- --gateway"));
    const verify = all.findIndex((s) => s.run?.includes("bun run desktop:stage -- --verify"));
    const build = all.findIndex((s) => s.run?.includes("tauri build"));
    expect(stage).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(stage);
    expect(build).toBeGreaterThan(verify);
    // The artifact path takes the sidecars from the gateway artifact's own directory.
    expect(all[stage]?.run).toContain('SIDECAR_DIR="dist/nimbus-gateway-${ARTIFACT_TARGET}"');
  });

  test("GPG-signs the Linux bundles; the Windows and macOS seams get their files but no secrets", () => {
    const all = steps(desktop.doc, BUILD);
    const gpg = all.find((s) => s.run?.includes("scripts/sign-linux-gpg.sh"));
    expect(gpg?.env).toEqual({
      GPG_PRIVATE_KEY: "${{ secrets.GPG_SIGNING_SUBKEY }}",
      GPG_PASSPHRASE: "${{ secrets.GPG_PASSPHRASE }}",
    });
    for (const ext of [".AppImage", ".deb", ".rpm"]) expect(gpg?.run).toContain(ext);
    // Slice 1 ruling: signing only the outer .dmg / installer would leave the inner .app / exes
    // unsigned, so these seams stay no-ops until slice 7 adds the env and the inner signing.
    const win = all.find((s) => s.run?.includes("scripts/sign/sign-windows.ps1"));
    expect(win).toBeDefined();
    expect(win?.env).toBeUndefined();
    expect(win?.run).toContain("-setup.exe");
    const mac = all.find((s) => s.run?.includes("scripts/sign/sign-macos.sh"));
    expect(mac).toBeDefined();
    expect(mac?.env).toBeUndefined();
    expect(mac?.run).toContain(".dmg");
    expect(desktop.text).not.toMatch(/secrets\.(WINDOWS_|APPLE_)/);
  });

  test("secret detection finds a secret however the expression is spaced, and only that name", () => {
    expect(readsSecret("x: ${{secrets.GPG_PASSPHRASE}}", "GPG_PASSPHRASE")).toBe(true);
    expect(readsSecret("x: ${{ secrets.GPG_PASSPHRASE }}", "GPG_PASSPHRASE")).toBe(true);
    expect(readsSecret("x: ${{\tsecrets.GPG_PASSPHRASE\n}}", "GPG_PASSPHRASE")).toBe(true);
    expect(readsSecret("x: ${{ secrets.GPG_PASSPHRASE_OLD }}", "GPG_PASSPHRASE")).toBe(false);
    expect(readsSecret("x: ${{ secrets.GPG_PASSPHRASE }}", "PASSPHRASE")).toBe(false);
  });

  test("the credential registry lists it as a consumer of exactly the GPG secrets", () => {
    for (const entry of CREDENTIAL_REGISTRY) {
      const listed = entry.consumedBy.includes(".github/workflows/release-desktop.yml");
      const reads = readsSecret(desktop.text, entry.name);
      expect([entry.name, listed]).toEqual([entry.name, reads]);
    }
  });

  test("checks the bundled gateway, CLI and helper are byte-identical to the staged inputs", () => {
    const all = steps(desktop.doc, BUILD);
    const build = all.findIndex((s) => s.run?.includes("tauri build"));
    const check = all.findIndex((s) => s.run?.includes('cmp "$bundled" "$staged"'));
    const firstSign = all.findIndex((s) => s.run?.includes("sign-"));
    expect(check).toBeGreaterThan(build);
    expect(firstSign).toBeGreaterThan(check);
    const run = all[check]?.run ?? "";
    for (const needle of [
      "--appimage-extract",
      "dpkg-deb -x",
      "rpm2cpio",
      "Contents/MacOS",
      'STAGED="packages/ui/src-tauri/binaries"',
      "nimbus-sandbox-helper",
    ]) {
      expect(run).toContain(needle);
    }
  });

  test("restores the Rust cache without saving the release target/ into ci-rust's key", () => {
    const setup = steps(desktop.doc, BUILD).find(
      (s) => s.uses === "./.github/actions/setup-rust-tauri",
    );
    expect(setup?.with).toEqual({ "run-checks": "false", "cache-save": "false" });
    const action = loadYaml(
      readFileSync(join(REPO_ROOT, ".github", "actions", "setup-rust-tauri", "action.yml"), "utf8"),
    ) as { inputs: Record<string, { default?: string }>; runs: { steps: Step[] } };
    expect(action.inputs["cache-save"]?.default).toBe("true");
    const caches = action.runs.steps.filter((s) => s.uses?.startsWith("actions/cache") === true);
    const save = caches.find((s) => s.uses?.startsWith("actions/cache@") === true);
    const restore = caches.find((s) => s.uses?.startsWith("actions/cache/restore@") === true);
    expect(save?.if).toBe("inputs.cache-save != 'false'");
    expect(restore?.if).toBe("inputs.cache-save == 'false'");
    expect(restore?.with).toEqual(save?.with);
  });

  test("says a dispatch needs a tag that contains desktop:stage", () => {
    expect(desktop.text).toContain("A dispatch works only for tags whose tree has `desktop:stage`");
  });

  test("uploads workflow artifacts only, never a release asset", () => {
    expect(desktop.text).not.toContain("gh release upload");
    expect(desktop.text).not.toContain("action-gh-release");
    expect(Object.keys(desktop.doc.jobs).some((n) => n.includes("publish"))).toBe(false);
    const upload = steps(desktop.doc, BUILD).find(
      (s) => s.uses?.startsWith("actions/upload-artifact@") === true,
    );
    expect(upload?.with?.["name"]).toBe("nimbus-desktop-${{ matrix.target.artifact_target }}");
    expect(upload?.with?.["retention-days"]).toBe(30);
    expect(job(desktop.doc, BUILD).permissions).toEqual({ contents: "read", actions: "read" });
    expect(job(desktop.doc, BUILD)["timeout-minutes"]).toBe(60);
  });

  test("pins every action to a SHA release.yml already uses", () => {
    const pinned = new Set(
      [...release.text.matchAll(/uses:\s*(\S+@[0-9a-f]{40})/g)].map((m) => m[1]),
    );
    const used = [...desktop.text.matchAll(/uses:\s*(\S+)/g)]
      .map((m) => m[1] ?? "")
      .filter((u) => !u.startsWith("./"));
    expect(used.length).toBeGreaterThan(0);
    for (const u of used) expect(pinned.has(u)).toBe(true);
  });
});
