// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions and shell `${VAR}` text read from the workflow, not JS templates.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * Phase 9 slice 4b-1: `publish-desktop` in `release-desktop.yml` attaches the desktop bundles to the
 * release and publishes `desktop-latest.json` last, only from a complete build of a stable tag (owner
 * decision 9). These checks pin the order and the gates a reordering would break silently.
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
  readonly if?: string;
  readonly needs?: string | readonly string[];
  readonly environment?: string;
  readonly permissions?: Record<string, string>;
  readonly "timeout-minutes"?: number;
  readonly steps?: readonly Step[];
}

const text = readFileSync(join(REPO_ROOT, ".github", "workflows", "release-desktop.yml"), "utf8");
const doc = loadYaml(text) as { jobs: Record<string, Job> };
const publish = doc.jobs["publish-desktop"];
const steps: readonly Step[] = publish?.steps ?? [];
const at = (needle: string): number => steps.findIndex((s) => s.run?.includes(needle) === true);
const rel = steps.find((s) => s.id === "rel");
const STABLE = "!contains(needs.resolve-tag.outputs.tag, '-')";

describe("release-desktop.yml publish-desktop (Phase 9 slice 4b-1)", () => {
  test("runs only after every build leg succeeded, for a stable tag, in the release environment", () => {
    expect(publish?.needs).toEqual(["resolve-tag", "build-desktop"]);
    expect(publish?.if).toBe(`needs.build-desktop.result == 'success' && ${STABLE}`);
    expect(publish?.environment).toBe("release");
    expect(publish?.permissions).toEqual({ actions: "write", contents: "read" });
    expect(publish?.["timeout-minutes"]).toBe(30);
  });

  test("every release write uses the release-bot token, scoped to this repository", () => {
    const mint = steps.find((s) => s.uses?.startsWith("actions/create-github-app-token@") === true);
    expect(mint?.with).toMatchObject({ repositories: "Nimbus", "permission-contents": "write" });
    const writes = steps.filter((s) => /gh release (upload|edit)/.test(s.run ?? ""));
    expect(writes.length).toBeGreaterThanOrEqual(3);
    for (const s of writes) {
      expect(s.env?.["GH_TOKEN"]).toBe("${{ steps.app-token.outputs.token }}");
      expect(s.run).toContain('--repo "$GITHUB_REPOSITORY"');
    }
    expect(rel?.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
  });

  test("checks out the workflow's commit, and reads the tag's own tauri.conf.json", () => {
    const co = steps.find((s) => s.uses?.startsWith("actions/checkout@") === true);
    expect(co?.with).toEqual({ "persist-credentials": false });
    expect(rel?.run).toContain(
      '"repos/$GITHUB_REPOSITORY/contents/packages/ui/src-tauri/tauri.conf.json?ref=$TAG" > tag-tauri.conf.json',
    );
    expect(rel?.run).toContain('if [ "$VERSION" != "${TAG#v}" ]; then');
    expect(rel?.run).toContain("--json isDraft");
    expect(steps[at("desktop-release-assets.ts manifest")]?.run).toContain(
      "--conf tag-tauri.conf.json",
    );
  });

  test("fails before anything is uploaded when the GPG secrets are missing, and checks the .asc", () => {
    expect(rel?.env).toMatchObject({
      GPG_PRIVATE_KEY: "${{ secrets.GPG_SIGNING_SUBKEY }}",
      GPG_PASSPHRASE: "${{ secrets.GPG_PASSPHRASE }}",
    });
    expect(rel?.run).toContain('if [ -z "$GPG_PRIVATE_KEY" ] || [ -z "$GPG_PASSPHRASE" ]; then');
    expect(steps[at("sign-linux-gpg.sh stage/SHA256SUMS-desktop")]?.run).toContain(
      "if [ ! -s stage/SHA256SUMS-desktop.asc ]; then",
    );
  });

  test("order: check, stage, checksum and sign, attach, manifest, read back, label", () => {
    const order = [
      steps.indexOf(rel ?? {}),
      at("desktop-release-assets.ts stage"),
      at("sign-linux-gpg.sh stage/SHA256SUMS-desktop"),
      at('gh release upload "$TAG" stage/*'),
      at("desktop-release-assets.ts manifest"),
      at("--json assets"),
      at("nimbus-desktop-experimental"),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("the bundles are staged with GPG signatures required; a pre-4a tag skips the updater files", () => {
    const run = steps[at("desktop-release-assets.ts stage")]?.run ?? "";
    expect(run).toContain("flags=(--require-asc)");
    expect(run).toContain("--no-updater");
  });

  test("the manifest goes up last, only when the tag's app has the updater", () => {
    const step = steps[at("desktop-release-assets.ts manifest")];
    expect(step?.if).toBe("steps.rel.outputs.updater == 'true'");
    expect(step?.run).toContain('gh release upload "$TAG" desktop-latest.json');
    const uploads = steps.filter((s) => s.run?.includes("gh release upload") === true);
    expect(uploads).toHaveLength(2);
    expect(uploads.at(-1)).toBe(step);
    for (const s of uploads) expect(s.run).toContain("--clobber");
  });

  test("the experimental label is added once, from the checked-in notes with the version filled in", () => {
    const run = steps[at("nimbus-desktop-experimental")]?.run ?? "";
    expect(run).toContain("grep -qF '<!-- nimbus-desktop-experimental -->' notes.md");
    expect(run).toContain('sed "s/<version>/${TAG#v}/g" scripts/desktop/desktop-release-notes.md');
    // Slice 7a: the signing paragraph names macOS signed only when both macOS legs notarized.
    // Slice 7c-1: the markers are read once, in the facts step, and the notes use its output.
    expect(run).toContain('if [ "$NOTARIZED" = yes ]; then');
    const facts = steps.find((s) => s.name === "Notarized, and the latest release?")?.run ?? "";
    expect(facts).toContain("[ -f notarized/macos-x64 ] && [ -f notarized/macos-arm64 ]");
    expect(run).toContain("scripts/desktop/desktop-release-notes-signing-macos.md");
    expect(run).toContain("scripts/desktop/desktop-release-notes-signing-none.md");
    expect(run).toContain('$0 == "<signing>"');
    const notes = readFileSync(
      join(REPO_ROOT, "scripts", "desktop", "desktop-release-notes.md"),
      "utf8",
    );
    expect(notes.startsWith("<!-- nimbus-desktop-experimental -->\n")).toBe(true);
    expect(notes).toContain("nimbus-desktop_<version>_amd64.deb");
    expect(notes.split("\n").filter((l) => l === "<signing>")).toHaveLength(1);
    for (const kind of ["none", "macos"]) {
      const text = readFileSync(
        join(REPO_ROOT, "scripts", "desktop", `desktop-release-notes-signing-${kind}.md`),
        "utf8",
      );
      expect(text).toContain(
        "https://nimbus-agent.dev/user-guide/install/#desktop-app-experimental",
      );
    }
  });

  test("no run body expands an expression; values arrive through env", () => {
    for (const s of steps) expect(s.run ?? "").not.toContain("${{");
  });

  test("a failed build or publish of a stable tag opens one tracking issue; a success closes it", () => {
    const alert = doc.jobs["desktop-health-alert"];
    expect(alert?.needs).toEqual(["resolve-tag", "build-desktop", "publish-desktop"]);
    expect(alert?.if).toBe(`always() && needs.resolve-tag.result == 'success' && ${STABLE}`);
    expect(alert?.permissions).toEqual({ issues: "write" });
    const run = alert?.steps?.at(-1)?.run ?? "";
    expect(run).toContain('title="The desktop app is not publishing"');
    expect(run).toContain('if [[ "$PUBLISH" == "success" ]]; then');
  });
});

describe("release.yml carries the previous desktop-latest.json forward (Phase 9 slice 4b-1)", () => {
  const releaseDoc = loadYaml(
    readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8"),
  ) as { jobs: Record<string, Job> };
  const pubSteps: readonly Step[] = releaseDoc.jobs["publish-release"]?.steps ?? [];
  const carryAt = pubSteps.findIndex((s) => s.run?.includes("carry-desktop-manifest.ts") === true);
  const carryStep = pubSteps[carryAt] as (Step & { "continue-on-error"?: boolean }) | undefined;

  test("after the release and its asset check, stable tags only, never failing the release", () => {
    const verifyAt = pubSteps.findIndex(
      (s) => s.run?.includes("verify-release-assets.ts") === true,
    );
    expect(verifyAt).toBeGreaterThanOrEqual(0);
    expect(carryAt).toBeGreaterThan(verifyAt);
    expect(carryStep?.if).toBe("${{ !contains(github.ref_name, '-') }}");
    expect(carryStep?.["continue-on-error"]).toBe(true);
    expect(carryStep?.env?.["GH_TOKEN"]).toBe("${{ steps.app-token.outputs.token }}");
    expect(carryStep?.run).toBe('bun scripts/release/carry-desktop-manifest.ts --tag "$TAG"');
  });
});

describe("release-desktop.yml checks the macOS Mach-O signatures (Phase 9 slice 4b-1)", () => {
  const build: readonly Step[] = doc.jobs["build-desktop"]?.steps ?? [];
  const i = build.findIndex((s) => s.name === "Check the Mach-O signatures (macOS)");
  const run = build[i]?.run ?? "";

  test("after the macOS smoke, before the sign seams", () => {
    const smoke = build.findIndex(
      (s) => s.name === "Prove the upgrade over a headless install (macOS)",
    );
    const firstSign = build.findIndex((s) => s.name?.startsWith("Sign the") === true);
    expect(smoke).toBeGreaterThanOrEqual(0);
    expect(i).toBe(smoke + 1);
    expect(firstSign).toBe(i + 1);
    expect(build[i]?.if).toBe("runner.os == 'macOS'");
  });

  test("every arm64 Mach-O must verify; on Intel the gateway and CLI must", () => {
    expect(run).toContain('codesign --verify --strict "$f"');
    expect(run).toContain("aarch64-*|*:Contents/MacOS/nimbus|*:Contents/MacOS/nimbus-gateway)");
    expect(run).toContain('kind="$(file -b "$f")"');
    expect(run).not.toMatch(/file -b[^\n]*\| *grep -q/);
    expect(run).toContain('codesign -dv "$APP" 2>&1 || true');
    expect(run.trimEnd().endsWith('exit "$bad"')).toBe(true);
  });

  test("the app's own executable passes on its own ad hoc signature, and only it", () => {
    // v12.5.0: `codesign --verify --strict` on the main executable judges the unsealed bundle.
    expect(run).toContain(
      `MAIN="Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Contents/Info.plist")"`,
    );
    const main = run.indexOf('if [ "$rel" = "$MAIN" ]; then');
    expect(main).toBeGreaterThan(run.indexOf('codesign --verify --strict "$f"'));
    expect(main).toBeLessThan(run.indexOf('case "$TRIPLE:$rel" in'));
    expect(run).toContain('sig="$(codesign -dv "$f" 2>&1 || true)"');
    expect(run).toContain('*"Signature=adhoc"*)');
    // `codesign -d` only reads the signature: the ad hoc one must also verify, on a copy outside
    // the bundle, or the executable fails the step.
    const adhoc = run.indexOf('*"Signature=adhoc"*)');
    const verify = run.indexOf('codesign --verify --strict "$alone"', adhoc);
    expect(verify).toBeGreaterThan(adhoc);
    expect(run.indexOf('cp "$f" "$alone"')).toBeLessThan(verify);
    expect(run.slice(verify, run.indexOf("esac", verify))).toContain("bad=1");
  });
});

describe("publish-desktop asks for the apt/dnf repos again (Phase 9 slice 4b-2)", () => {
  const i = at("gh workflow run publish-linux-repo.yml");
  const step = steps[i];

  test("comes after the read-back and the label, in Actions mode only", () => {
    expect(i).toBeGreaterThan(at("--json assets"));
    expect(i).toBeGreaterThan(at("nimbus-desktop-experimental"));
    expect(step?.if).toBe(
      "steps.facts.outputs.latest == 'true' && vars.NIMBUS_LINUX_REPO_DEPLOY == 'actions'",
    );
  });

  test("only for the latest release: an older tag's publish would move apt's headless deb back", () => {
    const facts = steps.find((s) => s.name === "Notarized, and the latest release?")?.run ?? "";
    expect(facts).toContain(
      'latest="$(gh api "repos/$GITHUB_REPOSITORY/releases/latest" --jq .tag_name)"',
    );
    expect(facts).toContain('if [ "$latest" = "$TAG" ]; then');
    expect(facts).toContain('echo "latest=true" >> "$GITHUB_OUTPUT"');
  });

  test("dispatches the repo publish for this tag from main, with the job's own token", () => {
    expect(step?.run).toContain(
      'gh workflow run publish-linux-repo.yml --repo "$GITHUB_REPOSITORY" --ref main -f tag_name="$TAG"',
    );
    expect(step?.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
  });

  test("the dispatched workflow takes the tag as its one input", () => {
    const repo = loadYaml(
      readFileSync(join(REPO_ROOT, ".github", "workflows", "publish-linux-repo.yml"), "utf8"),
    ) as { on: { workflow_dispatch: { inputs: Record<string, unknown> } } };
    expect(Object.keys(repo.on.workflow_dispatch.inputs)).toEqual(["tag_name"]);
  });
});

describe("publish-desktop dispatches the desktop cask and winget package (Phase 9 slice 7c-1)", () => {
  const step = steps.find((s) => s.name === "Publish the desktop cask and winget package");

  test("is the last step, gated on the latest release only, never on the Linux repo mode", () => {
    expect(steps.indexOf(step as never)).toBe(steps.length - 1);
    expect(step?.if).toBe("steps.facts.outputs.latest == 'true'");
  });

  test("passes the tag and the notarized fact the release notes used", () => {
    expect(step?.run).toContain("gh workflow run publish-desktop-channels.yml");
    expect(step?.run).toContain('-f tag_name="$TAG" -f notarized="$NOTARIZED"');
    expect(step?.env?.["NOTARIZED"]).toBe("${{ steps.facts.outputs.notarized }}");
    const notes = steps.find(
      (s) => s.name === "Label the desktop app experimental in the release notes",
    );
    expect(notes?.env?.["NOTARIZED"]).toBe("${{ steps.facts.outputs.notarized }}");
  });
});
