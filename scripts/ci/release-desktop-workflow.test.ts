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
 * Release run's own gateway and CLI, and uploads them as workflow artifacts (Phase 9 slice 1). These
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
  readonly "working-directory"?: string;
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

  test("GPG-signs the Linux bundles; macOS signs with the Apple secrets, Windows gets none", () => {
    const all = steps(desktop.doc, BUILD);
    const gpg = all.find((s) => s.run?.includes("scripts/sign-linux-gpg.sh"));
    expect(gpg?.env).toEqual({
      GPG_PRIVATE_KEY: "${{ secrets.GPG_SIGNING_SUBKEY }}",
      GPG_PASSPHRASE: "${{ secrets.GPG_PASSPHRASE }}",
    });
    for (const ext of [".AppImage", ".deb", ".rpm"]) expect(gpg?.run).toContain(ext);
    // Slice 1 ruling: signing only the outer installer would leave the inner exes unsigned, so the
    // Windows seam stays a no-op (owner, 2026-12-11: Windows signing deferred).
    const win = all.find((s) => s.run?.includes("scripts/sign/sign-windows.ps1"));
    expect(win).toBeDefined();
    expect(win?.env).toBeUndefined();
    expect(win?.run).toContain("-setup.exe");
    expect(desktop.text).not.toMatch(/secrets\.WINDOWS_/);
    // Slice 7a: the macOS app is signed inside-out, then the rebuilt .dmg notarized.
    const mac = all.find((s) => s.run?.includes("scripts/sign/sign-macos-desktop.sh"));
    expect(mac?.if).toBe(
      "runner.os == 'macOS' && hashFiles('scripts/sign/sign-macos-desktop.sh') != ''",
    );
    expect(Object.keys(mac?.env ?? {}).sort()).toEqual([
      "APPLE_CERT_P12_BASE64",
      "APPLE_CERT_PASSWORD",
      "APPLE_DEVELOPER_ID_APP",
      "APPLE_NOTARY_ID",
      "APPLE_NOTARY_PASSWORD",
      "APPLE_TEAM_ID",
      "ARTIFACT_TARGET",
    ]);
    expect(mac?.run).toContain('--marker "dist/notarized/${ARTIFACT_TARGET}"');
    // Before the updater tarball, so it holds the stapled app.
    const updater = all.findIndex((s) => s.env?.["TAURI_SIGNING_PRIVATE_KEY"] !== undefined);
    expect(all.indexOf(mac as (typeof all)[number])).toBeLessThan(updater);
    expect(all.some((s) => s.run?.includes("scripts/sign/sign-macos.sh") === true)).toBe(false);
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

  // Slice 4b-1: publish-desktop attaches them to the release (release-desktop-publish.test.ts).
  test("build-desktop uploads its bundles as workflow artifacts, read-only", () => {
    const uploads = steps(desktop.doc, BUILD).filter(
      (s) => s.uses?.startsWith("actions/upload-artifact@") === true,
    );
    const upload = uploads.find((s) => s.with?.["name"]?.toString().startsWith("nimbus-desktop-"));
    expect(upload?.with?.["name"]).toBe("nimbus-desktop-${{ matrix.target.artifact_target }}");
    expect(upload?.with?.["retention-days"]).toBe(30);
    // Slice 7a: the notarization marker travels as its own artifact, outside the bundle set.
    const marker = uploads.find((s) => s !== upload);
    expect(marker?.with?.["name"]).toBe("desktop-notarized-${{ matrix.target.artifact_target }}");
    expect(uploads).toHaveLength(2);
    expect(job(desktop.doc, BUILD).permissions).toEqual({ contents: "read", actions: "read" });
    expect(job(desktop.doc, BUILD)["timeout-minutes"]).toBe(120);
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

/**
 * The package paths a `docker run … fedora:42` rpm smoke passes, resolved through the
 * `NAME="$(one <path>…)"` assignments in the same run text. The container sees only the
 * `-v "$PWD:/w:ro"` mount, so each must be workspace-relative. The mount is read-only: the
 * root container installs about 270 packages, and in a release that runs before the signing step.
 */
function dockerSmokePackagePaths(run: string): Record<string, string> {
  const at = run.indexOf("docker run");
  if (at < 0) return {};
  const out: Record<string, string> = {};
  for (const m of run.slice(at).matchAll(/--(desktop|headless|fake-newer) "\$\{?(\w+)\}?"/g)) {
    const name = m[2] ?? "";
    const assigned = new RegExp(`\\b${name}="\\$\\(one ([^ )]+)`).exec(run);
    out[m[1] ?? ""] = assigned?.[1] ?? `<unassigned ${name}>`;
  }
  return out;
}

/** Phase 9 slice 3c: the Linux packages' overlay, markers, relations and the upgrade smoke. */
describe("release-desktop.yml, Linux packages (Phase 9 slice 3c)", () => {
  const all = steps(desktop.doc, BUILD);
  const OVERLAY_GUARD = "[ -f src-tauri/binaries/linux/packages.conf.json ]";
  const MARKER_GUARD = '[ -f "$STAGED/linux/packages.conf.json" ]';
  const LINUX_SMOKE = "scripts/desktop/linux-upgrade-smoke.sh";

  test("the build passes the deb relations overlay, from packages/ui, only when it exists", () => {
    const build = all.find((s) => s.run?.includes("tauri build"));
    expect(build?.["working-directory"]).toBe("packages/ui");
    const run = build?.run ?? "";
    expect(run).toContain('case "$RUNNER_OS" in');
    expect(run).toContain(`if ${OVERLAY_GUARD}; then`);
    expect(run).toContain("--config src-tauri/binaries/linux/packages.conf.json");
    expect(run.indexOf(OVERLAY_GUARD)).toBeLessThan(run.indexOf("--config"));
    expect(run).not.toContain("packages/ui/");
  });

  test("the bundled-binaries check runs the shared package checks, post-3c only", () => {
    const run = all.find((s) => s.run?.includes('cmp "$bundled" "$staged"'))?.run ?? "";
    const guard = run.indexOf(`if ${MARKER_GUARD}; then`);
    expect(guard).toBeGreaterThan(0);
    const call =
      'bash scripts/desktop/linux-package-checks.sh --bundle "$BUNDLE" --overlay "$STAGED/linux/packages.conf.json"';
    expect(run.indexOf(call)).toBeGreaterThan(guard);
    // The same script desktop-linux-upgrade-smoke.yml runs on every PR; no inline copy remains.
    expect(run).not.toContain("dpkg-deb -f");
    expect(run).not.toContain("rpm -qp");
    expect(run).not.toContain("nimbus-channel");
    const checks = readFileSync(
      join(REPO_ROOT, "scripts", "desktop", "linux-package-checks.sh"),
      "utf8",
    );
    expect(checks).toContain("/usr/lib/Nimbus/nimbus-channel");
  });

  test("a corrupt rpm payload fails loudly before the tolerated rpm2cpio exit", () => {
    const run = all.find((s) => s.run?.includes('cmp "$bundled" "$staged"'))?.run ?? "";
    const verify = run.indexOf('rpm -K --nosignature "${rpms[0]}"');
    expect(verify).toBeGreaterThan(0);
    expect(verify).toBeLessThan(run.indexOf('{ rpm2cpio "${rpms[0]}" || true; }'));
  });

  test("installs rpm and the session tools after an apt-get update", () => {
    const run = all.find((s) => s.name === "Install Linux bundling tools")?.run ?? "";
    const update = run.indexOf("sudo apt-get update");
    expect(update).toBeGreaterThanOrEqual(0);
    expect(update).toBeLessThan(run.indexOf("apt-get install"));
    for (const p of ["rpm", "dbus-x11", "gnome-keyring", "libsecret-tools", "rpm2cpio", "cpio"]) {
      expect(run).toMatch(new RegExp(`\\s${p}(\\s|$)`));
    }
  });

  test("the Linux smoke runs after the Windows smoke and before the GPG signing", () => {
    const windows = all.findIndex((s) => s.run?.includes("windows-upgrade-smoke.ps1"));
    const linux = all.findIndex((s) => s.run?.includes(LINUX_SMOKE));
    const gpg = all.findIndex((s) => s.name === "Sign the Linux bundles (GPG)");
    expect(windows).toBeGreaterThan(0);
    expect(linux).toBeGreaterThan(windows);
    expect(linux).toBeLessThan(gpg);
    const s = all[linux];
    // A rebuild of a tag cut before slice 3c has no smoke script: skipped.
    expect(s?.if).toBe(
      "runner.os == 'Linux' && hashFiles('scripts/desktop/linux-upgrade-smoke.sh') != ''",
    );
    expect(s?.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
  });

  test("the Linux smoke installs THIS tag's headless packages and expects THIS tag's CLI", () => {
    const run = all.find((s) => s.run?.includes(LINUX_SMOKE))?.run ?? "";
    expect(run).toContain(
      'gh release download "$TAG" --repo "$GITHUB_REPOSITORY" --pattern "nimbus-headless_*_amd64.deb" --pattern "nimbus-headless-*-x86_64.rpm" --dir dist/smoke-headless',
    );
    expect(run).toContain('CLI_VERSION="${TAG#v}"');
    expect(run).toContain(`bash ${LINUX_SMOKE} fake-headless`);
    expect(run).toContain("--version 99.0.0 --out dist/smoke-fake-headless");
    expect(run).toContain(`bash scripts/ci/run-with-optional-dbus.sh bash ${LINUX_SMOKE} deb`);
    expect(run.indexOf("fake-headless")).toBeLessThan(run.indexOf(`${LINUX_SMOKE} deb`));
    expect(run.indexOf(`${LINUX_SMOKE} deb`)).toBeLessThan(run.indexOf("docker run"));
  });

  test("the rpm smoke runs in fedora:42 on workspace-relative packages, as a runner", () => {
    const run = all.find((s) => s.run?.includes(LINUX_SMOKE))?.run ?? "";
    expect(run).toContain(
      'docker run --rm -e GITHUB_ACTIONS=true -e RUNNER_OS=Linux -v "$PWD:/w:ro" -w /w fedora:42',
    );
    expect(run).not.toContain('-v "$PWD:/w" ');
    const paths = dockerSmokePackagePaths(run);
    expect(Object.keys(paths).sort()).toEqual(["desktop", "fake-newer", "headless"]);
    expect(paths["desktop"]?.startsWith("packages/ui/")).toBe(true);
    expect(paths["headless"]?.startsWith("dist/")).toBe(true);
    expect(paths["fake-newer"]?.startsWith("dist/")).toBe(true);
    expect(run).not.toContain("RUNNER_TEMP");
  });
});

/** Phase 9 slice 3d: the macOS app's first launch over a headless install, on each macOS leg. */
describe("release-desktop.yml, macOS upgrade smoke (Phase 9 slice 3d)", () => {
  const all = steps(desktop.doc, BUILD);
  const MACOS_SMOKE = "scripts/desktop/macos-upgrade-smoke.sh";
  const NAME = "Prove the upgrade over a headless install (macOS)";
  const at = all.findIndex((s) => s.name === NAME);
  const run = all[at]?.run ?? "";

  test("runs after the Linux smoke and before the GPG signing, skipped for a pre-3d tag", () => {
    const linux = all.findIndex((s) => s.run?.includes("scripts/desktop/linux-upgrade-smoke.sh"));
    const gpg = all.findIndex((s) => s.name === "Sign the Linux bundles (GPG)");
    expect(linux).toBeGreaterThan(0);
    expect(at).toBeGreaterThan(linux);
    expect(at).toBeLessThan(gpg);
    expect(all[at]?.if).toBe(
      "runner.os == 'macOS' && hashFiles('scripts/desktop/macos-upgrade-smoke.sh') != ''",
    );
    expect(all[at]?.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
  });

  test("installs THIS tag's headless .pkg and tarball for the leg's arch, and expects THIS tag's CLI", () => {
    expect(run).toContain("macos-x64) ARCH=x64 ;;");
    expect(run).toContain("macos-arm64) ARCH=arm64 ;;");
    expect(run).toContain(
      'gh release download "$TAG" --repo "$GITHUB_REPOSITORY" --pattern "nimbus-headless-macos-${ARCH}.pkg" --pattern "nimbus-headless-macos-${ARCH}.tar.gz" --dir dist/smoke-headless',
    );
    expect(run).toContain('--cli-version "${TAG#v}"');
    expect(run).toContain('--headless-version "${TAG#v}"');
    const fake = run.indexOf(`bash ${MACOS_SMOKE} fake-pkg`);
    const smoke = run.indexOf(`bash ${MACOS_SMOKE} run`);
    expect(fake).toBeGreaterThan(run.indexOf("gh release download"));
    expect(smoke).toBeGreaterThan(fake);
    expect(run).toContain('--triple "$TRIPLE" --version 99.0.0 --out dist/smoke-fake-headless');
  });

  test("the Windows and Linux smoke steps keep their places", () => {
    const windows = all.findIndex((s) => s.run?.includes("windows-upgrade-smoke.ps1"));
    const linux = all.findIndex((s) => s.run?.includes("scripts/desktop/linux-upgrade-smoke.sh"));
    expect(linux).toBe(windows + 1);
    expect(at).toBe(linux + 1);
    // Slice 4b-1's Mach-O signature check sits between the macOS smoke and the sign seams.
    expect(all[at + 1]?.name).toBe("Check the Mach-O signatures (macOS)");
    expect(all[at + 2]?.name).toBe("Sign the Linux bundles (GPG)");
  });
});
