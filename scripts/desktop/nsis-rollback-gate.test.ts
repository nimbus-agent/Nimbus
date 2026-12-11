import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createPsRunner, noPowerShell, q, helperSrc as src } from "./nsis-install-helper-ps.ts";

/**
 * Phase 9 slice 4c-2b: the desktop app rolls back by running the PREVIOUS release's Windows
 * installer. Tauri's downgrade check is off (`allowDowngrades: true`), so the hooks refuse every
 * desktop downgrade except the app's own rollback: `NimbusGuiInit` lets a GUI or passive
 * downgrade through only with `/UPDATE` and `/NIMBUSROLLBACK`, and the PreInstall helper (every
 * mode, silent included) only when `update-state.json` names this very move. Nothing here touches
 * the registry or the real data folder.
 */

setDefaultTimeout(30_000);
const ps = createPsRunner();
afterAll(() => ps.dispose());

const HOOKS = join(
  import.meta.dir,
  "..",
  "..",
  "packages",
  "ui",
  "src-tauri",
  "nsis",
  "installer-hooks.nsh",
);
const RUST_FLAG = join(
  import.meta.dir,
  "..",
  "..",
  "packages",
  "ui",
  "src-tauri",
  "src",
  "desktop_rollback_run.rs",
);
const hooks = readFileSync(HOOKS, "utf8");

function body(re: RegExp, what: string): string {
  const m = re.exec(hooks);
  if (m?.[1] === undefined) throw new Error(`installer-hooks.nsh has no ${what}`);
  return m[1];
}

const FNS = ["Test-NimbusSemver", "Compare-NimbusVersion", "Get-NimbusDesktopDowngradeRefusal"];

async function refusal(
  installed: string | null,
  installer: string,
  rollback: boolean,
  state: string | null,
): Promise<unknown> {
  const arg = (v: string | null) => (v === null ? "$null" : q(v));
  return ps.run(
    FNS,
    `$r = Get-NimbusDesktopDowngradeRefusal -Installed ${arg(installed)} -InstallerVersion ${q(installer)} -Rollback $${rollback} -StateJson ${arg(state)}
if ($null -eq $r) { 'null' } else { ConvertTo-Json -Compress -InputObject $r }`,
  );
}

const rollingBack = (from: string, to: string) =>
  JSON.stringify({ rollback: { previousVersion: to }, rollingBack: { from, to, at: 1 } });

describe.skipIf(noPowerShell)("the helper's desktop downgrade gate", () => {
  test("an upgrade, a reinstall and an unknown installed version go on", async () => {
    expect(await refusal("12.5.0", "12.6.0", false, null)).toBeNull();
    expect(await refusal("12.6.0", "12.6.0", false, null)).toBeNull();
    expect(await refusal(null, "12.6.0", false, null)).toBeNull();
    expect(await refusal("garbage", "12.6.0", false, null)).toBeNull();
  });

  test("a downgrade without the flag is refused, even with a matching state", async () => {
    expect(await refusal("12.6.0", "12.5.0", false, rollingBack("12.6.0", "12.5.0"))).toBe(
      "A newer Nimbus (12.6.0) is installed. This installer is 12.5.0; install Nimbus 12.6.0 or newer instead.",
    );
  });

  test("the flag alone is not enough: the state must name this very move", async () => {
    const refused = (v: unknown) => expect(String(v)).toStartWith("A newer Nimbus (12.6.0)");
    refused(await refusal("12.6.0", "12.5.0", true, null));
    refused(await refusal("12.6.0", "12.5.0", true, "not json"));
    refused(await refusal("12.6.0", "12.5.0", true, "[]"));
    refused(await refusal("12.6.0", "12.5.0", true, JSON.stringify({ rollback: {} })));
    refused(await refusal("12.6.0", "12.5.0", true, rollingBack("12.6.0", "12.4.0")));
    refused(await refusal("12.6.0", "12.5.0", true, rollingBack("12.7.0", "12.5.0")));
    refused(
      await refusal(
        "12.6.0",
        "12.5.0",
        true,
        JSON.stringify({ rollingBack: { from: "12.6.0", to: 12.5 } }),
      ),
    );
  });

  test("the app's own rollback goes on", async () => {
    expect(await refusal("12.6.0", "12.5.0", true, rollingBack("12.6.0", "12.5.0"))).toBeNull();
  });
});

describe("the installer hooks wire the gate", () => {
  test("the app passes the flag the hooks look for", () => {
    expect(readFileSync(RUST_FLAG, "utf8")).toContain(
      'pub const ROLLBACK_INSTALLER_ARG: &str = "/NIMBUSROLLBACK";',
    );
  });

  test("NimbusGuiInit refuses a downgrade unless both /NIMBUSROLLBACK and /UPDATE are given", () => {
    const fn = body(/^Function NimbusGuiInit\n([\s\S]*?)^FunctionEnd$/m, "NimbusGuiInit");
    const cmp = fn.indexOf("{VersionCompare}");
    const decide = fn.slice(cmp, fn.indexOf("MessageBox MB_ICONSTOP"));
    expect(decide).toMatch(/StrCpy \$5 "refuse"/);
    expect(decide).toMatch(
      /\$\{GetOptions\} \$3 "\/NIMBUSROLLBACK" \$4\s+\$\{IfNot\} \$\{Errors\}/,
    );
    expect(decide).toMatch(
      /\$\{GetOptions\} \$3 "\/UPDATE" \$4\s+\$\{IfNot\} \$\{Errors\}\s+StrCpy \$5 "rollback"/,
    );
    expect(decide).toMatch(/\$\{If\} \$5 == "refuse"\s/);
    // $5 is the function's own: saved and restored like $0-$4.
    expect(fn).toMatch(/Push \$4\s+Push \$5\s/);
    expect(fn).toMatch(/Pop \$5\s+Pop \$4\s/);
  });

  test("PreInstall turns /NIMBUSROLLBACK into -Rollback for the helper", () => {
    const pre = body(/^!macro NSIS_HOOK_PREINSTALL\n([\s\S]*?)^!macroend$/m, "PREINSTALL hook");
    expect(pre).toMatch(/StrCpy \$R5 ""/);
    expect(pre).toMatch(
      /\$\{GetOptions\} \$R4 "\/NIMBUSROLLBACK" \$R4\s+\$\{IfNot\} \$\{Errors\}\s+StrCpy \$R5 "-Rollback"/,
    );
    expect(pre).toMatch(/!insertmacro NIMBUS_RUN_BUNDLED_HELPER PreInstall "\$R5"/);
    // NIMBUS_EXEC_HELPER saves only $R0-$R3, so the hook's own registers are its to keep.
    const exec = body(/^!macro NIMBUS_EXEC_HELPER[^\n]*\n([\s\S]*?)^!macroend$/m, "exec macro");
    expect(exec).not.toMatch(/\$R[45]\b/);
  });

  test("the helper takes -Rollback and gates PreInstall before its plan", () => {
    expect(src).toMatch(/\[switch\]\$Rollback\r?\n\)/);
    expect(src).toContain("-IsRollback $Rollback.IsPresent");
    expect(src).toContain(
      'UpdateState  = Join-Path $env:LOCALAPPDATA "Nimbus\\data\\update-state.json"',
    );
    const pre = src.slice(src.indexOf("function Invoke-NimbusPreInstall {"));
    const gate = pre.indexOf("Get-NimbusDesktopDowngradeRefusal");
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(pre.indexOf("Get-NimbusPreInstallPlan"));
    expect(pre.slice(gate, pre.indexOf("Get-NimbusPreInstallPlan"))).toMatch(/return 3/);
  });
});
