// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions and shell `${VAR}` text read from the workflow and the script, not JS templates.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { jobsWithoutTimeout } from "../audit/workflow-lint.ts";

/**
 * `scripts/desktop/linux-upgrade-smoke.sh` installs and removes the real `nimbus-headless` and
 * desktop packages, starts gateways and lets the package scripts signal them, so it must only ever
 * run on a disposable GitHub Actions Linux runner (Phase 9 slice 3c). These tests run ONLY its
 * guard, always with at least one of GITHUB_ACTIONS / RUNNER_OS unset or refusing, and with package
 * paths that do not exist, so a broken guard would still stop at argument validation before any
 * side effect. The rest is pinned statically: the script's shape and the PR workflow that runs it.
 */

setDefaultTimeout(30_000);

const REPO = join(import.meta.dir, "..", "..");
const SCRIPT = join(import.meta.dir, "linux-upgrade-smoke.sh");
const scriptText = existsSync(SCRIPT) ? readFileSync(SCRIPT, "utf8") : "";
const WORKFLOWS = join(REPO, ".github", "workflows");
const GUARD_MESSAGE =
  "linux-upgrade-smoke.sh runs only on a disposable GitHub Actions Linux runner (GITHUB_ACTIONS=true and RUNNER_OS=Linux)";

const bash = Bun.which("bash");
const scratch = mkdtempSync(join(tmpdir(), "nimbus-linux-upgrade-smoke-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function runGuarded(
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
      SCRIPT,
      "deb",
      "--desktop",
      missing("Nimbus_0.0.1_amd64.deb"),
      "--headless",
      missing("nimbus-headless_0.0.1_amd64.deb"),
      "--fake-newer",
      missing("nimbus-headless_99.0.0_amd64.deb"),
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

describe("linux-upgrade-smoke.sh refuses to run off a GitHub Actions Linux runner", () => {
  test.skipIf(!bash)("outside GitHub Actions (on a Linux runner OS)", async () => {
    const r = await runGuarded(undefined, "Linux");
    expect(r.code).toBe(2);
    expect(r.out).toContain(GUARD_MESSAGE);
  });

  test.skipIf(!bash)("in GitHub Actions on a non-Linux runner", async () => {
    const r = await runGuarded("true", "Windows");
    expect(r.code).toBe(2);
    expect(r.out).toContain(GUARD_MESSAGE);
  });

  test.skipIf(!bash)("with neither variable set", async () => {
    const r = await runGuarded(undefined, undefined);
    expect(r.code).toBe(2);
    expect(r.out).toContain(GUARD_MESSAGE);
  });
});

/** The script's lines that the shell runs: no shebang, no comments, no blank lines. */
const codeLines = scriptText
  .split("\n")
  .map((l) => l.trimEnd())
  .filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));

describe("linux-upgrade-smoke.sh, statically", () => {
  test("the guard is the first statement and tests both variables", () => {
    expect(scriptText.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(codeLines.slice(0, 4)).toEqual([
      'if [ "${GITHUB_ACTIONS:-}" != "true" ] || [ "${RUNNER_OS:-}" != "Linux" ]; then',
      `  echo "${GUARD_MESSAGE}" >&2`,
      "  exit 2",
      "fi",
    ]);
  });

  test("every package install, reinstall and removal runs through $SUDO", () => {
    const commands = codeLines.filter((l) =>
      /\b(?:apt-get (?:install|remove)|dnf (?:install|remove|reinstall|swap))\b/.test(l),
    );
    expect(commands.length).toBeGreaterThanOrEqual(12);
    for (const c of commands) {
      expect([c, /\$SUDO (?:apt-get|dnf) /.test(c)]).toEqual([c, true]);
    }
  });

  test("apt runs non-interactively and every package argument is made absolute", () => {
    expect(codeLines).toContain("export DEBIAN_FRONTEND=noninteractive");
    for (const v of ["DESKTOP", "HEADLESS", "FAKE_NEWER"]) {
      expect(scriptText).toContain(`${v}="$(realpath -e -- "$${v}")"`);
    }
  });

  test("ownership and package checks match exact names, never a nimbus prefix", () => {
    expect(scriptText).toContain("dpkg -S");
    expect(scriptText).toContain("grep -q '^nimbus: '");
    expect(scriptText).toContain("grep -q '^nimbus-headless: '");
    // Every grep pattern that names nimbus is anchored to a whole package name.
    const patterns = [...scriptText.matchAll(/\bgrep -q[A-Za-z]* ('[^']*'|"[^"]*")/g)].map(
      (m) => m[1] ?? "",
    );
    expect(patterns.length).toBeGreaterThan(5);
    for (const p of patterns.filter((x) => x.includes("nimbus"))) {
      expect(["'^nimbus: '", "'^nimbus-headless: '"]).toContain(p);
    }
    const rpmQf = codeLines.filter((l) => l.includes("rpm -qf"));
    expect(rpmQf.length).toBeGreaterThan(0);
    for (const l of rpmQf) expect(l).toContain("--qf '%{NAME}");
    expect(scriptText).toContain("dpkg-query -W -f='${db:Status-Status}'");
    expect(scriptText).toContain("rpm -q --qf '%{NAME}'");
  });

  test("nimbus update and nimbus doctor are captured with || true, their output asserted", () => {
    const captures = codeLines.filter((l) => /\$\(.*nimbus (?:update|doctor)\b/.test(l));
    expect(captures.length).toBe(2);
    for (const c of captures) expect(c.endsWith("|| true")).toBe(true);
  });

  test("a refused command records its own exit code, not a negated one", () => {
    expect(scriptText).toContain(
      'refused() {\n  if out="$("$@" 2>&1 </dev/null)"; then\n    rc=0\n  else\n    rc=$?\n  fi\n}',
    );
    // `if ! cmd; then rc=$?` would record the negated status, which is always 0.
    expect(scriptText).not.toMatch(/if ! [^\n]*\n\s*rc=\$\?/);
    expect(codeLines.filter((l) => l.includes("rc=$?")).length).toBe(1);
    expect(
      codeLines.filter((l) => l.includes('refused $SUDO apt-get install -y "$DESKTOP"')).length,
    ).toBe(1);
  });

  test("rpm (owner ruling 2026-12-08): a plain install over headless is refused, dnf swap upgrades", () => {
    const step3 = scriptText.slice(scriptText.indexOf('step "3:'), scriptText.indexOf('step "4:'));
    const plain = step3.indexOf('refused $SUDO dnf install -y "$DESKTOP"');
    const swap = step3.indexOf('$SUDO dnf swap -y nimbus-headless "$DESKTOP"');
    expect(plain).toBeGreaterThan(0);
    expect(swap).toBeGreaterThan(plain);
    expect(step3).toContain('grep -qF "conflicts with file from package"');
    const step6 = scriptText.slice(scriptText.indexOf('step "6:'));
    expect(step6).toContain('refused $SUDO dnf install -y "$DESKTOP"');
    // The %pre refusal still guards an explicit swap; what dnf then does to the newer headless is
    // recorded, not asserted (a stated bound).
    expect(step6).toContain('refused $SUDO dnf swap -y nimbus-headless "$DESKTOP"');
    expect(scriptText).not.toContain("--allowerasing");
  });

  test("$HOME is read only for the sentinel path", () => {
    const uses = codeLines.filter((l) => l.includes("$HOME") || l.includes("${HOME"));
    expect(uses).toEqual(['SENTINEL="$HOME/.local/share/nimbus/smoke-sentinel"']);
    expect(scriptText).not.toMatch(/~\//);
  });

  test("the refusal text it expects is the packages' own", () => {
    const packaging = readFileSync(join(import.meta.dir, "linux-packaging.ts"), "utf8");
    expect(packaging).toContain(
      '"A newer Nimbus (<installed>) is installed. This package is <V>; install Nimbus <installed> or newer instead."',
    );
    expect(scriptText).toContain(
      '"A newer Nimbus (99.0.0) is installed. This package is ${REFUSAL_V};"',
    );
    expect(packaging).toContain("Stopped $nimbus_n running Nimbus process(es) from $nimbus_exe.");
    // The stop lines are matched whole, with the count recorded when each gateway started, after
    // dropping the \r that apt's dpkg pty puts on every maintainer-script line.
    const noCr = "//$'\\r'/}";
    expect(scriptText).toContain(
      `grep -qxF "Stopped $HEADLESS_N running Nimbus process(es) from $HEADLESS_GATEWAY." <<<"\${install_out${noCr}"`,
    );
    expect(scriptText).toContain(
      `grep -qxF "Stopped $GATEWAY_N running Nimbus process(es) from $DESKTOP_GATEWAY." <<<"\${out${noCr}"`,
    );
  });

  test("step 4 reinstalls under a running desktop gateway, which must survive it", () => {
    const step4 = scriptText.slice(scriptText.indexOf('step "4:'), scriptText.indexOf('step "5:'));
    const start = step4.indexOf("nimbus start --no-wizard");
    const pids = step4.indexOf('GATEWAY_PIDS="$(pids_of_exe "$DESKTOP_GATEWAY")"');
    const reinstall = step4.indexOf('$SUDO apt-get install --reinstall -y "$DESKTOP"');
    expect(start).toBeGreaterThan(0);
    expect(pids).toBeGreaterThan(start);
    expect(reinstall).toBeGreaterThan(pids);
    expect(step4).toContain('$SUDO dnf reinstall -y "$DESKTOP"');
    // The no-stop assertion is deb-only: nothing runs in the rpm container, so there it could not
    // fail, and the rpm leg only records that its stop path was not exercised.
    const checks = step4.slice(step4.indexOf("pkg_installed nimbus || fail"));
    const debArm = checks.slice(
      checks.indexOf('if [ "$MODE" = "deb" ]; then'),
      checks.indexOf("\nelse\n"),
    );
    expect(debArm).toContain(
      'if grep -qF \'Stopped \' <<<"$out"; then fail "the reinstall stopped a Nimbus process"; fi',
    );
    expect(step4.split("Stopped ").length - 1).toBe(1);
    expect(checks.slice(checks.indexOf("\nelse\n"))).toContain(
      "recorded (rpm): no Nimbus process runs in the container",
    );
    expect(step4).toContain('pid_runs_exe "$pid" "$DESKTOP_GATEWAY" || fail');
    expect(step4.indexOf('pid_runs_exe "$pid"')).toBeGreaterThan(reinstall);
    // Step 5 removes with step 4's gateway still running; it starts none of its own.
    const step5 = scriptText.slice(scriptText.indexOf('step "5:'), scriptText.indexOf('step "6:'));
    expect(step5).not.toContain("nimbus start");
  });

  test("the recorded gateway counts wait for a stable count, not the first match", () => {
    // wait_for_exe returns on the first matching process; a second one starting a moment later
    // would make the exact Stopped-line count flaky, so each count is taken once it holds steady.
    const helper = scriptText.slice(
      scriptText.indexOf("settled_count_of_exe() {"),
      scriptText.indexOf("\n}\n", scriptText.indexOf("settled_count_of_exe() {")),
    );
    expect(helper).toContain("sleep 1");
    expect(helper).toContain(
      'if [ "$same" -ge 2 ]; then\n      [ "$cur" -gt 0 ] || return 1\n      echo "$cur"\n      return 0\n    fi',
    );
    expect(helper).toContain("return 1");
    expect(scriptText).toContain(
      'HEADLESS_N="$(settled_count_of_exe "$HEADLESS_GATEWAY")" || fail',
    );
    expect(scriptText).toContain('GATEWAY_N="$(settled_count_of_exe "$DESKTOP_GATEWAY")" || fail');
    expect(scriptText).not.toMatch(/_N="\$\(count_of_exe /);
    // The pids are read after the count settles, so they agree with it.
    expect(scriptText.indexOf('GATEWAY_PIDS="$(pids_of_exe "$DESKTOP_GATEWAY")"')).toBeGreaterThan(
      scriptText.indexOf('GATEWAY_N="$(settled_count_of_exe'),
    );
  });

  test("the header's prose lines (not the usage lines) stay within 100 columns", () => {
    const header = scriptText.slice(0, scriptText.indexOf("\nif ["));
    const prose = header.split("\n").filter((l) => !l.startsWith("#   linux-upgrade-smoke.sh "));
    for (const line of prose) expect(line.length).toBeLessThanOrEqual(100);
    expect(header).toContain(
      "#   6. a newer headless is installed: the desktop package is refused, nothing changes.",
    );
  });

  test("a running process counts by its exe, live or deleted", () => {
    expect(scriptText).toContain(
      'pid_runs_exe() {\n  local target\n  target="$(readlink "/proc/$1/exe" 2>/dev/null)" || return 1\n  [ "$target" = "$2" ] || [ "$target" = "$2 (deleted)" ]\n}',
    );
  });

  test("an unreadable headless version fails the preconditions", () => {
    expect(scriptText).toContain(
      'h="$(dpkg-deb -f "$HEADLESS" Version)" || fail "cannot read the headless package\'s version"',
    );
    expect(scriptText).toContain(
      'h="$(rpm -qp --qf \'%{VERSION}\' "$HEADLESS" 2>/dev/null)" || fail "cannot read the headless package\'s version"',
    );
  });

  test("stays under the 500-line limit", () => {
    expect(scriptText.split("\n").length).toBeLessThan(500);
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

/**
 * The package paths a `docker run … fedora:42` rpm smoke passes, resolved through the
 * `NAME="$(one <path>…)"` assignments in the same run text. The container sees only the
 * `-v "$PWD:/w:ro"` mount, so each must be workspace-relative. The mount is read-only: the
 * root container installs about 270 packages, and in a release that runs before the signing step.
 */
function dockerSmokePackagePaths(run: string): Record<string, string> {
  const at = run.indexOf("docker run");
  if (at < 0) return {};
  const docker = run.slice(at);
  const out: Record<string, string> = {};
  for (const m of docker.matchAll(/--(desktop|headless|fake-newer) "\$\{?(\w+)\}?"/g)) {
    const flag = m[1] ?? "";
    const name = m[2] ?? "";
    const assigned = new RegExp(`\\b${name}="\\$\\(one ([^ )]+)`).exec(run);
    out[flag] = assigned?.[1] ?? `<unassigned ${name}>`;
  }
  return out;
}

const smoke = workflow("desktop-linux-upgrade-smoke.yml");
const desktop = workflow("release-desktop.yml");
const SMOKE_RUN = "scripts/desktop/linux-upgrade-smoke.sh";

describe("desktop-linux-upgrade-smoke.yml", () => {
  const job = smoke.doc.jobs["upgrade-smoke"];
  const steps = job?.steps ?? [];
  const at = (needle: string): number => steps.findIndex((s) => s.run?.includes(needle));

  test("runs by hand and on a PR touching the Linux packaging", () => {
    expect(smoke.doc.on["workflow_dispatch"]).toBeNull();
    const pr = smoke.doc.on["pull_request"] as { paths?: string[] };
    expect(pr.paths).toEqual([
      "packages/ui/src-tauri/tauri.linux.conf.json",
      "packages/ui/src-tauri/tauri.conf.json",
      "scripts/desktop/stage-desktop-sidecars.ts",
      "scripts/desktop/linux-packaging.ts",
      "scripts/desktop/linux-upgrade-smoke.sh",
      "scripts/desktop/linux-package-checks.sh",
      "scripts/desktop/repack-appimage.sh",
      "scripts/desktop/fetch-appimage-tools.sh",
      "scripts/ci/run-with-optional-dbus.sh",
      "scripts/package-linux-installers.ts",
      "scripts/package-linux-installers/**",
      "scripts/release/rpm-spec.ts",
      "packages/cli/src/commands/doctor-bwrap.ts",
      ".github/actions/setup-rust-tauri/**",
      ".github/workflows/desktop-linux-upgrade-smoke.yml",
    ]);
  });

  test("one ubuntu-24.04 job with a 90-minute timeout and read-only contents", () => {
    expect(Object.keys(smoke.doc.jobs)).toEqual(["release-only", "upgrade-smoke"]);
    expect(job?.["runs-on"]).toBe("ubuntu-24.04");
    expect(job?.["timeout-minutes"]).toBe(90);
    expect(jobsWithoutTimeout(smoke.text)).toEqual([]);
    expect(smoke.doc.permissions).toEqual({});
    expect(job?.permissions).toEqual({ contents: "read" });
  });

  test("checks out the triggering ref without persisting credentials", () => {
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@") === true);
    expect(checkout?.with).toEqual({ "persist-credentials": false });
  });

  test("updates apt before installing the packaging and session tools", () => {
    const tools = steps[at("apt-get install -y patchelf")]?.run ?? "";
    expect(tools.indexOf("sudo apt-get update")).toBeGreaterThanOrEqual(0);
    expect(tools.indexOf("sudo apt-get update")).toBeLessThan(tools.indexOf("apt-get install"));
    for (const p of ["rpm", "rpm2cpio", "cpio", "dbus-x11", "gnome-keyring", "libsecret-tools"]) {
      expect(tools).toMatch(new RegExp(`\\s${p}(\\s|$)`));
    }
  });

  test("downloads the latest release's headless packages, stages --dev, verifies, builds, smokes", () => {
    const download = at("gh release download");
    const stage = at("bun run desktop:stage -- --dev");
    const verify = at("bun run desktop:stage -- --verify");
    const build = at("bunx tauri build");
    const fake = at(`${SMOKE_RUN} fake-headless`);
    const deb = at(`${SMOKE_RUN} deb`);
    const rpm = at("docker run");
    expect(download).toBeGreaterThanOrEqual(0);
    expect(stage).toBeGreaterThan(download);
    expect(verify).toBeGreaterThan(stage);
    expect(build).toBeGreaterThan(verify);
    expect(fake).toBeGreaterThan(build);
    expect(deb).toBeGreaterThan(fake);
    expect(rpm).toBeGreaterThan(deb);
    const dl = steps[download];
    expect(dl?.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
    expect(dl?.run).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(dl?.run).toContain('--pattern "nimbus-headless_${VERSION}_amd64.deb"');
    expect(dl?.run).toContain('--pattern "nimbus-headless-${VERSION}-x86_64.rpm"');
    expect(dl?.run).toContain("--dir dist/smoke-headless");
    const b = steps[build];
    expect(b?.["working-directory"]).toBe("packages/ui");
    expect(b?.env?.["NO_STRIP"]).toBe("true");
    expect(b?.run).toContain("--config src-tauri/binaries/linux/packages.conf.json");
    expect(steps[fake]?.run).toContain("--version 99.0.0 --out dist/smoke-fake-headless");
    // The --dev binaries are this branch's: their version is the root package.json's.
    expect(steps[deb]?.run).toContain(
      `bash scripts/ci/run-with-optional-dbus.sh bash ${SMOKE_RUN} deb`,
    );
    expect(steps[deb]?.run).toContain("jq -er .version package.json");
  });

  test("checks the built packages with the script release-desktop.yml runs, before the smokes", () => {
    const check = at("scripts/desktop/linux-package-checks.sh");
    expect(check).toBeGreaterThan(at("bunx tauri build"));
    expect(check).toBeLessThan(at(`${SMOKE_RUN} fake-headless`));
    expect(steps[check]?.run).toBe(
      'bash scripts/desktop/linux-package-checks.sh --bundle "packages/ui/src-tauri/target/${TRIPLE}/release/bundle" --overlay packages/ui/src-tauri/binaries/linux/packages.conf.json',
    );
    // No inline copy of the checks is left to drift.
    expect(smoke.text).not.toContain("dpkg-deb -f");
    expect(smoke.text).not.toContain("rpm -qp");
  });

  test("the rpm smoke runs in fedora:42 on workspace-relative packages, as a runner", () => {
    const run = steps[at("docker run")]?.run ?? "";
    expect(run).toContain(
      'docker run --rm -e GITHUB_ACTIONS=true -e RUNNER_OS=Linux -v "$PWD:/w:ro" -w /w fedora:42',
    );
    expect(run).not.toContain('-v "$PWD:/w" ');
    const paths = dockerSmokePackagePaths(run);
    expect(Object.keys(paths).sort()).toEqual(["desktop", "fake-newer", "headless"]);
    expect(paths["desktop"]?.startsWith("packages/ui/")).toBe(true);
    expect(paths["headless"]?.startsWith("dist/smoke-headless/")).toBe(true);
    expect(paths["fake-newer"]?.startsWith("dist/smoke-fake-headless/")).toBe(true);
    expect(run).not.toContain("RUNNER_TEMP");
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
