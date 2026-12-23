// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions read from the workflows, not JS templates.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { jobsWithoutTimeout } from "../audit/workflow-lint.ts";

/**
 * `scripts/desktop/windows-upgrade-smoke.ps1` installs and removes the real headless MSI and the
 * desktop app and edits the user PATH, so it must only ever run on a disposable GitHub Actions
 * Windows runner (Phase 9 slice 3b). These tests run ONLY its guard, always with at least one of
 * GITHUB_ACTIONS / RUNNER_OS set to a refusing value, and with a -Setup path that does not exist,
 * so a broken guard would still stop at parameter validation before any side effect. The rest is
 * pinned statically: the two workflows that run it.
 */

setDefaultTimeout(30_000);

const REPO = join(import.meta.dir, "..", "..");
const SCRIPT = join(import.meta.dir, "windows-upgrade-smoke.ps1");
const scriptText = readFileSync(SCRIPT, "utf8");
const WORKFLOWS = join(REPO, ".github", "workflows");

const isWindows = process.platform === "win32";
const psHost = isWindows ? Bun.which("powershell.exe") : Bun.which("pwsh");
const scratch = mkdtempSync(join(tmpdir(), "nimbus-upgrade-smoke-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function runGuarded(
  githubActions: string,
  runnerOs: string,
): Promise<{ code: number; out: string }> {
  const env: Record<string, string | undefined> = { ...process.env };
  env["GITHUB_ACTIONS"] = githubActions;
  env["RUNNER_OS"] = runnerOs;
  // Never a real setup: a broken guard would fail parameter validation, not install anything.
  env["GH_TOKEN"] = "";
  if (isWindows) {
    const systemRoot = process.env["SystemRoot"];
    if (!systemRoot) throw new Error("SystemRoot is unset");
    env["PSModulePath"] = join(systemRoot, "system32", "WindowsPowerShell", "v1.0", "Modules");
  }
  const proc = Bun.spawn(
    [
      psHost ?? "pwsh",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      SCRIPT,
      "-Setup",
      join(scratch, "does-not-exist-setup.exe"),
      "-Version",
      "0.0.1",
      "-ExpectedCliVersion",
      "0.0.1",
      "-Tag",
      "v0.0.1",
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

describe("windows-upgrade-smoke.ps1 refuses to run off a GitHub Actions Windows runner", () => {
  test.skipIf(!psHost)("outside GitHub Actions (on a Windows runner OS)", async () => {
    const r = await runGuarded("", "Windows");
    expect(r.code).toBe(2);
    expect(r.out).toContain("windows-upgrade-smoke.ps1 refuses to run");
  });

  test.skipIf(!psHost)("in GitHub Actions on a non-Windows runner", async () => {
    const r = await runGuarded("true", "Linux");
    expect(r.code).toBe(2);
    expect(r.out).toContain("windows-upgrade-smoke.ps1 refuses to run");
  });

  test("the guard is the first statement after param(), before any side effect", () => {
    const guard = scriptText.indexOf(
      "if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {",
    );
    expect(guard).toBeGreaterThan(0);
    const paramClose = /\r?\n\)\r?\n/.exec(scriptText);
    expect(paramClose).not.toBeNull();
    const paramEnd = (paramClose?.index ?? 0) + (paramClose?.[0].length ?? 0);
    expect(scriptText.slice(paramEnd, guard).trim()).toBe("");
    for (const effect of ["Start-Process", "gh release download", ". $helperPath", "New-Item"]) {
      const at = scriptText.indexOf(effect, paramEnd);
      expect([effect, at > guard]).toEqual([effect, true]);
    }
  });

  test("the uninstaller keeps itself in place: _?= is its last argument, unquoted", () => {
    expect(scriptText).toContain("-Arguments @('/S', \"_?=$desktopDir\")");
  });

  test("the refusal run sets the test override only around the setup run", () => {
    const set = scriptText.indexOf("$env:NIMBUS_INSTALL_HELPER_TEST_HEADLESS_VERSION = '99.0.0'");
    const clear = scriptText.indexOf(
      "Remove-Item Env:\\NIMBUS_INSTALL_HELPER_TEST_HEADLESS_VERSION",
    );
    expect(set).toBeGreaterThan(0);
    expect(clear).toBeGreaterThan(set);
    expect(scriptText.match(/NIMBUS_INSTALL_HELPER_TEST_HEADLESS_VERSION/g)?.length).toBe(2);
  });

  test("the refusal run must exit 3, the hooks' refusal error level, with no warning fallback", () => {
    expect(scriptText).toContain(
      'Assert-That ($code -eq 3) "the setup /S over a newer headless install exited 3',
    );
    expect(scriptText).not.toContain("::warning::");
    expect(scriptText).not.toContain("install exited non-zero");
  });

  test("a timed-out nimbus start also stops the gateway gateway.json names", () => {
    const timeoutArm =
      /\} else \{\r?\n\s+Stop-Process -Id \$p\.Id[\s\S]*?\r?\n {2}\}\r?\n/.exec(scriptText)?.[0] ??
      "";
    expect(timeoutArm).toContain("$stateText = [IO.File]::ReadAllText($gatewayState)");
    expect(timeoutArm).toContain("$spawned = Get-NimbusStatePid $stateText");
    // The helper's liveness and name check guards the kill: a stale pid is never stopped.
    expect(timeoutArm).toMatch(
      /if \(Test-ShouldRunNimbusStop \$stateText \$spawnedName\) \{ Stop-Process -Id \$spawned -Force/,
    );
    expect(timeoutArm.match(/Stop-Process -Id \$spawned/g)?.length).toBe(1);
  });

  test("step 6 writes the user PATH through the helper's Set-UserPath (which broadcasts)", () => {
    expect(scriptText).toContain(
      String.raw`Set-UserPath -KeyPath 'HKCU:\Environment' -Edit (Add-PathEntry (Get-UserPathRaw -KeyPath 'HKCU:\Environment') $binDir)`,
    );
    expect(scriptText).not.toMatch(/Set-ItemProperty[^\n]*-Name Path/);
  });
});

interface Step {
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly shell?: string;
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
  const text = readFileSync(join(WORKFLOWS, name), "utf8");
  return { text, doc: loadYaml(text) as Workflow };
}

const smoke = workflow("desktop-windows-upgrade-smoke.yml");
const desktop = workflow("release-desktop.yml");
const SMOKE_RUN = "./scripts/desktop/windows-upgrade-smoke.ps1";

describe("desktop-windows-upgrade-smoke.yml", () => {
  const job = smoke.doc.jobs["upgrade-smoke"];
  const steps = job?.steps ?? [];

  test("runs by hand and on a PR touching the installer or the headless installers", () => {
    expect(smoke.doc.on["workflow_dispatch"]).toBeNull();
    const pr = smoke.doc.on["pull_request"] as { paths?: string[] };
    expect(pr.paths).toEqual([
      "packages/ui/src-tauri/nsis/**",
      "packages/ui/src-tauri/tauri.windows.conf.json",
      "packages/ui/src-tauri/tauri.conf.json",
      "scripts/desktop/stage-desktop-sidecars.ts",
      ".github/actions/setup-rust-tauri/**",
      "scripts/desktop/windows-upgrade-smoke.ps1",
      "scripts/windows/nimbus.wxs",
      "scripts/install/windows/install.ps1",
      ".github/workflows/desktop-windows-upgrade-smoke.yml",
    ]);
  });

  test("one windows-2025 job with a timeout and read-only contents", () => {
    expect(Object.keys(smoke.doc.jobs)).toEqual(["release-only", "upgrade-smoke"]);
    expect(job?.["runs-on"]).toBe("windows-2025");
    expect(jobsWithoutTimeout(smoke.text)).toEqual([]);
    expect(smoke.doc.permissions).toEqual({});
    expect(job?.permissions).toEqual({ contents: "read" });
  });

  test("checks out the triggering ref, not a tag, without persisting credentials", () => {
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@") === true);
    expect(checkout?.with).toEqual({ "persist-credentials": false });
  });

  test("stages the latest release's zip, verifies, builds the NSIS bundle, then runs the smoke", () => {
    const at = (needle: string): number => steps.findIndex((s) => s.run?.includes(needle));
    const resolve = at("gh release view --repo $env:GITHUB_REPOSITORY");
    const stage = at(
      "bun run desktop:stage -- --gateway dist/release-extracted/nimbus-gateway.exe",
    );
    const verify = at("bun run desktop:stage -- --verify");
    const build = at("bunx tauri build --bundles nsis --target $env:TRIPLE");
    const run = at(SMOKE_RUN);
    expect(resolve).toBeGreaterThanOrEqual(0);
    expect(stage).toBeGreaterThan(resolve);
    expect(verify).toBeGreaterThan(stage);
    expect(build).toBeGreaterThan(verify);
    expect(run).toBeGreaterThan(build);
    expect(steps[resolve]?.run).toContain("nimbus-headless-windows-x64.zip");
    expect(steps[resolve]?.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
    expect(steps[run]?.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
    expect(steps[run]?.shell).toBe("powershell");
    // The staged CLI is the release's, so the expected CLI version is the tag's.
    expect(steps[run]?.run).toContain(
      "-ExpectedCliVersion ($env:TAG -replace '^v', '') -Tag $env:TAG",
    );
  });

  test("every gh call names the repository", () => {
    // A gh invocation, not a message that quotes one ("gh release view exited ...").
    const ghCall = /\bgh release (?:view|download) (?!exited)[^\n]*/g;
    const calls = [...smoke.text.matchAll(ghCall)].map((m) => m[0]);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toContain("--repo $env:GITHUB_REPOSITORY");
    const scriptCalls = [...scriptText.matchAll(ghCall)].map((m) => m[0]);
    expect(scriptCalls.length).toBe(2);
    for (const c of scriptCalls) expect(c).toContain("--repo $env:GITHUB_REPOSITORY");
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

describe("release-desktop.yml runs the same smoke on its Windows leg", () => {
  const steps = desktop.doc.jobs["build-desktop"]?.steps ?? [];

  test("after the bundled-binaries check, Windows only, against the tag being built", () => {
    const check = steps.findIndex((s) => s.run?.includes('cmp "$bundled" "$staged"'));
    const run = steps.findIndex((s) => s.run?.includes(SMOKE_RUN));
    expect(check).toBeGreaterThanOrEqual(0);
    expect(run).toBe(check + 1);
    const s = steps[run];
    // A rebuild of a tag cut before slice 3b has no smoke script (and no helper): skipped.
    expect(s?.if).toBe(
      "runner.os == 'Windows' && hashFiles('scripts/desktop/windows-upgrade-smoke.ps1') != ''",
    );
    expect(existsSync(SCRIPT)).toBe(true);
    expect(s?.shell).toBe("powershell");
    expect(s?.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    // The job env's TAG is the resolved tag: its own MSI, never a newer one.
    expect(s?.run).toContain("-ExpectedCliVersion ($env:TAG -replace '^v', '') -Tag $env:TAG");
  });
});
