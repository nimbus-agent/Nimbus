// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions and shell `${VAR}` text read from the workflow and the script, not JS templates.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { jobsWithoutTimeout } from "../audit/workflow-lint.ts";

/**
 * `scripts/desktop/macos-upgrade-smoke.sh` (and the helpers it sources from
 * `macos-upgrade-smoke-lib.sh`) installs real `.pkg`s into the user's home, mounts a disk image,
 * launches the desktop app, starts and stops gateways, and moves `/Applications/Nimbus.app`, so it
 * must only ever run on a disposable GitHub Actions macOS runner (Phase 9 slice 3d). These tests
 * run ONLY the two guards, always with at least one of GITHUB_ACTIONS / RUNNER_OS unset or
 * refusing, and with paths that do not exist, so a broken guard would still stop at argument
 * validation before any side effect. The rest is pinned statically: the script's shape and the PR
 * workflow that runs it.
 */

setDefaultTimeout(30_000);

const REPO = join(import.meta.dir, "..", "..");
const SCRIPT = join(import.meta.dir, "macos-upgrade-smoke.sh");
const LIB = join(import.meta.dir, "macos-upgrade-smoke-lib.sh");
const read = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "");
const scriptText = read(SCRIPT);
const libText = read(LIB);
const WORKFLOWS = join(REPO, ".github", "workflows");
const GUARD_MESSAGE =
  "macos-upgrade-smoke.sh runs only on a disposable GitHub Actions macOS runner (GITHUB_ACTIONS=true and RUNNER_OS=macOS)";
const LIB_GUARD_MESSAGE =
  "macos-upgrade-smoke-lib.sh runs only on a disposable GitHub Actions macOS runner (GITHUB_ACTIONS=true and RUNNER_OS=macOS)";

const bash = Bun.which("bash");
const scratch = mkdtempSync(join(tmpdir(), "nimbus-macos-upgrade-smoke-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function runGuarded(
  file: string,
  githubActions: string | undefined,
  runnerOs: string | undefined,
): Promise<{ code: number; out: string }> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env["GITHUB_ACTIONS"];
  delete env["RUNNER_OS"];
  if (githubActions !== undefined) env["GITHUB_ACTIONS"] = githubActions;
  if (runnerOs !== undefined) env["RUNNER_OS"] = runnerOs;
  const missing = (name: string): string => join(scratch, "does-not-exist", name);
  const proc = Bun.spawn(
    [
      bash ?? "bash",
      file,
      "run",
      "--app",
      missing("Nimbus.app"),
      "--dmg",
      missing("Nimbus_0.0.1_aarch64.dmg"),
      "--headless-pkg",
      missing("nimbus-headless-macos-arm64.pkg"),
      "--headless-tar",
      missing("nimbus-headless-macos-arm64.tar.gz"),
      "--headless-version",
      "0.0.1",
      "--fake-newer-pkg",
      missing("nimbus-headless-fake-99.0.0.pkg"),
      "--version",
      "0.0.1",
      "--cli-version",
      "0.0.1",
    ],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: stdout + stderr };
}

const CASES: ReadonlyArray<[string, string | undefined, string | undefined]> = [
  ["outside GitHub Actions (on a macOS runner OS)", undefined, "macOS"],
  ["in GitHub Actions on a non-macOS runner", "true", "Linux"],
  ["with neither variable set", undefined, undefined],
];

describe("macos-upgrade-smoke.sh refuses to run off a GitHub Actions macOS runner", () => {
  for (const [name, gha, os] of CASES) {
    test.skipIf(!bash)(name, async () => {
      const r = await runGuarded(SCRIPT, gha, os);
      expect(r.code).toBe(2);
      expect(r.out).toContain(GUARD_MESSAGE);
    });
  }
});

describe("macos-upgrade-smoke-lib.sh refuses to run off a GitHub Actions macOS runner", () => {
  for (const [name, gha, os] of CASES) {
    test.skipIf(!bash)(name, async () => {
      const r = await runGuarded(LIB, gha, os);
      expect(r.code).toBe(2);
      expect(r.out).toContain(LIB_GUARD_MESSAGE);
    });
  }
});

/** A file's lines that the shell runs: no shebang, no comments, no blank lines. */
function codeLinesOf(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));
}
const codeLines = codeLinesOf(scriptText);
const libLines = codeLinesOf(libText);
const allLines = [...codeLines, ...libLines];

/** The text of `step "<n>:` up to the next step (or the end). */
function stepText(n: number): string {
  const from = scriptText.indexOf(`step "${n}:`);
  const to = scriptText.indexOf(`step "${n + 1}:`);
  if (from < 0) return "";
  return to < 0 ? scriptText.slice(from) : scriptText.slice(from, to);
}

const guardLines = (message: string): string[] => [
  'if [ "${GITHUB_ACTIONS:-}" != "true" ] || [ "${RUNNER_OS:-}" != "macOS" ]; then',
  `  echo "${message}" >&2`,
  "  exit 2",
  "fi",
];

describe("macos-upgrade-smoke.sh, statically", () => {
  test("the guard is the first statement of both files and tests both variables", () => {
    expect(scriptText.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(codeLines.slice(0, 4)).toEqual(guardLines(GUARD_MESSAGE));
    expect(libText.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(libLines.slice(0, 4)).toEqual(guardLines(LIB_GUARD_MESSAGE));
  });

  test("the helpers are sourced after the guard and set -euo pipefail", () => {
    const source = codeLines.indexOf('. "$REPO_ROOT/scripts/desktop/macos-upgrade-smoke-lib.sh"');
    expect(source).toBeGreaterThan(codeLines.indexOf("set -euo pipefail"));
    expect(codeLines.indexOf("set -euo pipefail")).toBeGreaterThan(3);
  });

  test("every installer -pkg installs into the user's home, never the system domain", () => {
    const installs = allLines.filter((l) => l.includes("installer -pkg"));
    expect(installs.length).toBe(3);
    for (const l of installs) {
      expect([l, l.includes("-target CurrentUserHomeDirectory")]).toEqual([l, true]);
    }
  });

  test("nothing runs as root", () => {
    for (const l of allLines) expect([l, /\bsudo\b/.test(l)]).toEqual([l, false]);
  });

  test("nimbus update and nimbus doctor are captured with || true, their output asserted", () => {
    const captures = allLines.filter((l) => /\$\(.*nimbus"? (?:update|doctor)\b/.test(l));
    expect(captures.length).toBe(2);
    for (const c of captures) expect(c.endsWith("|| true")).toBe(true);
    expect(scriptText).toContain('grep -qF "Installed with the Nimbus desktop app" <<<"$out"');
    expect(scriptText).toContain('grep -qF "[ok] Vector search: sqlite-vec loaded" <<<"$out"');
    expect(scriptText).toContain(
      'grep -qF "Nimbus.app/Contents/Frameworks/libsqlite3.dylib" <<<"$out"',
    );
  });

  test("the app is started only through launch(), never through open", () => {
    for (const l of allLines) expect([l, /\bopen\s+-/.test(l)]).toEqual([l, false]);
    const direct = allLines.filter((l) => l.includes('/Contents/MacOS/$EXE"'));
    expect(direct).toEqual(['  "$1/Contents/MacOS/$EXE" >"$RUNNER_TEMP/app-$LAUNCHES.log" 2>&1 &']);
    expect(libText).toContain("launch() {\n  LAUNCHES=$((LAUNCHES + 1))");
    expect(scriptText).toContain(
      'EXE="$(defaults read "$APP/Contents/Info" CFBundleExecutable)" || fail',
    );
  });

  test("$HOME is read only for the paths the flow names", () => {
    const uses = allLines.filter((l) => l.includes("$HOME") || l.includes("${HOME"));
    expect(uses.sort()).toEqual(
      [
        'LOCAL_BIN="$HOME/.local/bin"',
        'PKG_ROOT="$HOME/.local/nimbus"',
        'HEADLESS_GATEWAY="$HOME/.local/nimbus/bin/nimbus-gateway"',
        'LOGS_DIR="$HOME/Library/Logs"',
        'LOG="$HOME/Library/Logs/dev.nimbus.desktop/cli-link.log"',
        'LAUNCH_AGENTS="$HOME/Library/LaunchAgents"',
        'AUTOSTART_MARKER="$HOME/Library/Application Support/dev.nimbus.desktop/desktop-first-run"',
        'SENTINEL="$HOME/Library/Application Support/Nimbus/smoke-sentinel"',
        '  out="$(pkgutil --volume "$HOME" --pkgs 2>/dev/null || true)"',
        '    rc="$HOME/$f"',
      ].sort(),
    );
    expect(scriptText + libText).not.toMatch(/~\//);
  });

  test("NIMBUS_SQLITE_PATH from setup-nimbus-ci is dropped, so doctor proves the bundle's SQLite", () => {
    expect(codeLines).toContain("unset NIMBUS_SQLITE_PATH");
    expect(codeLines.indexOf("unset NIMBUS_SQLITE_PATH")).toBeLessThan(
      codeLines.findIndex((l) => l.startsWith('step "0:')),
    );
  });

  test("step 2 asserts the exact stop line for the settled count, unanchored (log lines are timestamped)", () => {
    const s2 = stepText(2);
    expect(s2).toContain('HEADLESS_N="$(settled_count_of_comm "$HEADLESS_GATEWAY")" || fail');
    expect(s2).toContain(
      'log_has "cli-link: Stopped $HEADLESS_N running Nimbus process(es) from $HEADLESS_GATEWAY." || fail',
    );
    expect(libText).toContain('grep -qF -- "$1" "$LOG"');
    expect(s2.indexOf("settled_count_of_comm")).toBeLessThan(s2.indexOf('launch "$INSTALLED_APP"'));
  });

  test("step 2 installs the release .pkg before the app is in /Applications, then waits for the receipt line", () => {
    const s2 = stepText(2);
    const install = s2.indexOf('installer -pkg "$HEADLESS_PKG" -target CurrentUserHomeDirectory');
    const ditto = s2.indexOf('ditto "$APP" "$INSTALLED_APP"');
    expect(install).toBeGreaterThan(0);
    expect(ditto).toBeGreaterThan(install);
    expect(s2).toContain('wait_log "cli-link: linked" 120');
    expect(s2).toContain('wait_log "cli-link: receipt dev.nimbus.headless " 60');
    expect(s2).toContain("check_path_blocks");
    expect(stepText(0)).not.toContain("ditto");
  });

  test("F6: each rc file with a marker holds exactly one block, and a file zsh reads holds one", () => {
    const fn = libText.slice(libText.indexOf("rc_markers() {"));
    expect(fn).toContain("for f in .zshrc .zprofile .bash_profile .bashrc .profile; do");
    expect(fn).toContain('n="$(grep -cxF "# >>> nimbus PATH >>>" "$rc" || true)"');
    expect(fn).toContain('[ "$n" -eq 1 ] || fail');
    expect(fn).toContain(".zshrc | .zprofile) zsh_reads=true ;;");
    expect(fn).toContain('[ "$zsh_reads" = "true" ] || fail');
  });

  test("F6 is deferred, never dropped: a failure still fails the run, after the later steps", () => {
    const calls = codeLines.filter((l) => l.includes("check_path_blocks"));
    expect(calls).toEqual(["defer_check check_path_blocks", "defer_check check_path_blocks"]);
    expect(libText).toContain(
      'defer_check() {\n  if ! ("$@"); then\n    DEFERRED="$DEFERRED [$CURRENT_STEP: $*]"\n  fi\n}',
    );
    expect(libText).toContain(
      'finish_deferred() {\n  [ -z "$DEFERRED" ] || fail "every other check passed, but these deferred checks failed:$DEFERRED"\n}',
    );
    // The last two code lines: the deferred verdict, then the success line.
    expect(codeLines.slice(-2)).toEqual([
      "finish_deferred",
      'echo "macos-upgrade-smoke: every step passed"',
    ]);
    // Nothing else is deferred.
    expect(allLines.filter((l) => l.includes("defer_check ")).length).toBe(2);
  });

  test("step 1 checks no link and no login item while the move dialog is open", () => {
    const s1 = stepText(1);
    expect(s1).toContain('hdiutil attach -nobrowse -readonly "$DMG"');
    expect(s1).toContain('wait_log "cli-link: not installed (disk-image)" 90');
    expect(s1).toContain('[ -e "$AUTOSTART_MARKER" ] && fail');
    expect(s1).toContain("new_launch_agents_naming_nimbus");
    expect(s1).toContain("kill_app");
    expect(s1.indexOf("kill_app")).toBeLessThan(s1.indexOf('detach_dmg "$MOUNT"'));
  });

  test("step 3 relaunches: the same link inodes, and no new Stopped line", () => {
    const s3 = stepText(3);
    expect(s3).toContain('stat -f %i "$LOCAL_BIN/nimbus"');
    expect(s3).toContain('wait_log "cli-link: up to date" 90');
    expect(s3).toContain('[ "$(log_count "Stopped ")" = "$stopped_before" ] || fail');
  });

  test("step 4 moves the app out of /Applications before the branch install.sh, and waits for a second link", () => {
    const s4 = stepText(4);
    const move = s4.indexOf('mv "$INSTALLED_APP" "$PARKED_APP"');
    const install = s4.indexOf("sh install.sh --yes");
    expect(move).toBeGreaterThan(0);
    expect(install).toBeGreaterThan(move);
    expect(s4).toContain('cp "$REPO_ROOT/scripts/install/unix/install.sh" "$TAR_DIR/install.sh"');
    expect(s4).toContain('wait_log "cli-link: linked" 120 2');
  });

  test("step 5 refuses with the branch-built .pkg, proving the preinstall saw the user's HOME", () => {
    const s5 = stepText(5);
    expect(s5).toContain(
      'refused installer -pkg "$FAKE_NEWER_PKG" -target CurrentUserHomeDirectory',
    );
    expect(s5).not.toContain("$HEADLESS_PKG");
    expect(s5).toContain('refused sh "$TAR_DIR/install.sh" --yes');
    expect(s5).toContain('grep -qF "$REVERSE_REFUSAL" <<<"$out"');
    expect(s5).toContain('grep -qF "$REVERSE_REFUSAL" <<<"$install_log"');
    expect(s5).toContain('grep -qF "Found: $LOCAL_BIN/nimbus" <<<"$install_log"');
    expect(s5).toContain('[ "$(app_cli_sum)" = "$sum_before" ] || fail');
    expect(scriptText).toContain(
      'REVERSE_REFUSAL="The Nimbus desktop app is installed and already includes the nimbus CLI. Uninstall the desktop app first if you want a CLI-only install."',
    );
  });

  test("step 6 waits for the newer-headless refusal with this app's version", () => {
    const s6 = stepText(6);
    expect(s6).toContain(
      'wait_log "cli-link: refused: A newer Nimbus (99.0.0) is installed. This app is $V;" 90',
    );
    expect(s6).toContain('grep -qF "NIMBUS_DISTRIBUTION_CHANNEL=pkg" "$LOCAL_BIN/nimbus"');
    expect(s6.indexOf('mv "$INSTALLED_APP" "$PARKED_APP"')).toBeLessThan(
      s6.indexOf('installer -pkg "$FAKE_NEWER_PKG"'),
    );
  });

  test("a refused command records its own exit code, not a negated one", () => {
    expect(libText).toContain(
      'refused() {\n  if out="$("$@" 2>&1 </dev/null)"; then\n    rc=0\n  else\n    rc=$?\n  fi\n}',
    );
    expect(scriptText + libText).not.toMatch(/if ! [^\n]*\n\s*rc=\$\?/);
    expect(allLines.filter((l) => l.includes("rc=$?")).length).toBe(1);
  });

  test("the preconditions refuse a headless package newer than the app", () => {
    expect(stepText(0)).toContain(
      'fail "the headless package ($H) is newer than the desktop app ($V), so the upgrade path would not be tested"',
    );
  });

  test("a pkgutil or ps listing is captured before it is matched (no SIGPIPE under pipefail)", () => {
    for (const l of allLines) {
      expect([l, /pkgutil[^|]*\|\s*grep -q/.test(l)]).toEqual([l, false]);
      expect([l, /\bps [^|]*\|\s*grep -q/.test(l)]).toEqual([l, false]);
    }
  });

  test("both files stay under the 500-line limit", () => {
    expect(scriptText.split("\n").length).toBeLessThan(500);
    expect(libText.split("\n").length).toBeLessThan(500);
  });
});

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
