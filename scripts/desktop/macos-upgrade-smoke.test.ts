// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions and shell `${VAR}` text read from the workflow and the script, not JS templates.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `scripts/desktop/macos-upgrade-smoke.sh` (and the helpers it sources from
 * `macos-upgrade-smoke-lib.sh`) installs real `.pkg`s into the user's home, mounts a disk image,
 * launches the desktop app, starts and stops gateways, and moves `/Applications/Nimbus.app`, so it
 * must only ever run on a disposable GitHub Actions macOS runner (Phase 9 slice 3d). These tests
 * run ONLY the two guards, always with at least one of GITHUB_ACTIONS / RUNNER_OS unset or
 * refusing, and with paths that do not exist, so a broken guard would still stop at argument
 * validation before any side effect. The rest is pinned statically: the script's shape (the PR
 * workflow is pinned by `macos-upgrade-smoke-workflow.test.ts`).
 */

setDefaultTimeout(30_000);

const SCRIPT = join(import.meta.dir, "macos-upgrade-smoke.sh");
const LIB = join(import.meta.dir, "macos-upgrade-smoke-lib.sh");
const read = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "");
const scriptText = read(SCRIPT);
const libText = read(LIB);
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
    // wait_gateway_ready runs doctor in the background under a wall-clock deadline instead.
    expect(libText).toContain('"$LOCAL_BIN/nimbus" doctor >"$tmp" 2>&1 </dev/null &');
    expect(libText).toContain('kill -KILL "$pid" 2>/dev/null || true');
    expect(libText).toContain('if grep -qF "Vector search:" <<<"$out"; then');
    // Only looks: a tag's smoke must never install another release over the one it tests.
    expect(scriptText).toContain('"$LOCAL_BIN/nimbus" update --check 2>&1');
    expect(scriptText).toContain('grep -q "^latest: " <<<"$out"');
    expect(scriptText).toContain('grep -qF "[ok] Vector search: sqlite-vec loaded" <<<"$out"');
    expect(scriptText).toContain(
      'grep -qF "Nimbus.app/Contents/Frameworks/libsqlite3.dylib" <<<"$out"',
    );
  });

  test("step 3 SIGKILLs a READY bundled gateway and requires a new, ready one while the app runs (slice 6)", () => {
    const step3 = stepText(3);
    const order = [
      'wait_gateway_ready 120 || { gateway_diagnostics; fail "the bundled gateway never became ready"; }',
      'settled_count_of_comm "$BUNDLE_GATEWAY" >/dev/null ||',
      "sleep 12",
      'killed="$(pids_of_comm "$BUNDLE_GATEWAY" | paste -sd',
      '[ -n "$killed" ] || {',
      "kill -KILL $killed || fail",
      "for _ in $(seq 1 120); do",
      "grep -vxF -f <(tr",
      'wait_gateway_ready 120 || { gateway_diagnostics; fail "the restarted gateway',
      '! pid_gone "$APP_PID" || fail',
      "quit_app",
    ];
    let at = 0;
    for (const needle of order) {
      const i = step3.indexOf(needle, at);
      expect([needle, i >= 0]).toEqual([needle, true]);
      at = i + needle.length;
    }
  });

  test("the app is started only through launch(), never through open", () => {
    for (const l of allLines) expect([l, /\bopen\s+-/.test(l)]).toEqual([l, false]);
    const direct = allLines.filter((l) => l.includes('/Contents/MacOS/$EXE"'));
    expect(direct).toEqual([
      '  SHELL="${LAUNCH_SHELL:-$SHELL}" "$1/Contents/MacOS/$EXE" >"$RUNNER_TEMP/app-$LAUNCHES.log" 2>&1 &',
    ]);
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

  test("F6: one block in each marked rc file, and the marked files are exactly the writer's targets", () => {
    const fn = libText.slice(libText.indexOf("rc_markers() {"));
    expect(fn).toContain("for f in .zshrc .zprofile .bash_profile .bashrc .profile; do");
    expect(fn).toContain('n="$(grep -cxF "# >>> nimbus PATH >>>" "$rc" || true)"');
    expect(fn).toContain('[ "$n" -eq 1 ] || fail');
    expect(fn).toContain('expected="$(expected_rc_targets "$1" "$2")"');
    expect(fn).toContain('[ "$(sorted_words "$marked")" = "$(sorted_words "$expected")" ] ||');
  });

  test("F6: step 2 checks the .pkg's blocks for this shell; step 4 proves the app's own write for zsh", () => {
    const s2 = stepText(2);
    expect(s2).toContain('defer_check check_path_blocks "${SHELL:-}" "$RC_EXISTING_0"');
    expect(s2).toContain('[ "$(log_count "PATH block added")" = "0" ] || fail');
    expect(stepText(0)).toContain('RC_EXISTING_0="$(existing_rc_files)"');
    const s4 = stepText(4);
    const strip = s4.indexOf("strip_path_blocks");
    const before = s4.indexOf('rc_before="$(existing_rc_files)"');
    const shell = s4.indexOf("LAUNCH_SHELL=/bin/zsh");
    const launch = s4.indexOf('launch "$INSTALLED_APP"');
    expect(strip).toBeGreaterThan(s4.indexOf("sh install.sh --yes"));
    expect(before).toBeGreaterThan(strip);
    expect(shell).toBeGreaterThan(before);
    expect(launch).toBeGreaterThan(shell);
    expect(s4.indexOf('LAUNCH_SHELL=""')).toBeGreaterThan(launch);
    expect(s4).toContain(
      'log_has "cli-link: PATH block added to ${LOCAL_BIN%/.local/bin}/.zshrc" || fail',
    );
    expect(s4).toContain('defer_check check_path_blocks /bin/zsh "$rc_before"');
  });

  // The function alone, extracted and run without the rest of the file: pure word logic, no guard
  // is bypassed and nothing on the system is read. The cases are cli_link_rc.rs rc_targets's.
  const expectedFn = libText.slice(
    libText.indexOf("expected_rc_targets() {"),
    libText.indexOf("\n}\n", libText.indexOf("expected_rc_targets() {")) + 3,
  );
  const RC_CASES: ReadonlyArray<[string, string, string]> = [
    ["/bin/zsh", "", ".zshrc"],
    ["", "", ".zshrc"],
    ["/bin/bash", "", ".profile"],
    ["/bin/bash", ".bash_profile .bashrc", ".bash_profile .bashrc"],
    ["/bin/zsh", ".bash_profile .bashrc", ".zshrc .bash_profile .bashrc"],
    ["/bin/bash", ".zshrc .bashrc", ".zshrc .bashrc"],
    ["/bin/zsh", ".zshrc", ".zshrc"],
  ];
  for (const [shell, existing, want] of RC_CASES) {
    test.skipIf(!bash)(`expected_rc_targets ${shell || "<unset>"} [${existing}] = ${want}`, () => {
      expect(expectedFn).toContain('"" | */zsh) out=" .zshrc" ;;');
      const r = Bun.spawnSync(
        [
          bash ?? "bash",
          "-c",
          `${expectedFn}\nexpected_rc_targets "$1" "$2"`,
          "_",
          shell,
          existing,
        ],
        { env: { PATH: process.env["PATH"] ?? "" } },
      );
      expect(r.stdout.toString()).toBe(want);
    });
  }

  test("F6 and doctor are deferred, never dropped: a failure still fails the run, after the later steps", () => {
    const calls = codeLines.filter((l) => l.startsWith("defer_check "));
    expect(calls).toEqual([
      'defer_check check_path_blocks "${SHELL:-}" "$RC_EXISTING_0"',
      "defer_check check_doctor",
      'defer_check check_path_blocks /bin/zsh "$rc_before"',
    ]);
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
    expect(allLines.filter((l) => /^\s*defer_check /.test(l)).length).toBe(3);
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

  test("R-VAULT expects a readable secret when the app bundles the headless build's own gateway", () => {
    // A tag's .pkg and app carry one gateway (one cdhash): the keychain item stays readable. A PR's
    // app is another build, refused the item, and doctor must name the key to re-enter.
    const hashes = scriptText.indexOf('headless_cdhash="$(cdhash_of "$HEADLESS_GATEWAY")"');
    expect(hashes).toBeGreaterThan(scriptText.indexOf('ditto "$APP" "$INSTALLED_APP"'));
    expect(hashes).toBeLessThan(scriptText.indexOf('launch "$INSTALLED_APP"'));
    expect(scriptText).toContain(
      '[ "$headless_cdhash" = "$bundle_cdhash" ] && SAME_GATEWAY_BUILD=yes',
    );
    const same = scriptText.indexOf('if [ "$SAME_GATEWAY_BUILD" = yes ]; then');
    expect(same).toBeGreaterThan(scriptText.indexOf("check_doctor() {"));
    expect(same).toBeLessThan(scriptText.indexOf('grep -qF "nimbus vault set $SEEDED_KEY"'));
    // A lost key would also leave doctor silent, so the same-build arm checks it is still listed.
    const listed = scriptText.indexOf('"$LOCAL_BIN/nimbus" vault list "$SEEDED_KEY"');
    expect(listed).toBeGreaterThan(same);
    expect(scriptText).toContain('grep -qxF "$SEEDED_KEY" <<<"$keys"');
  });

  test("both files stay under the 500-line limit", () => {
    expect(scriptText.split("\n").length).toBeLessThan(500);
    expect(libText.split("\n").length).toBeLessThan(500);
  });
});
