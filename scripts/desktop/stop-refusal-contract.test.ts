import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { refusalText, STOP_REFUSED_EXIT_CODE } from "../../packages/cli/src/commands/stop.ts";
import { REFUSED_LINE } from "../install/windows/fake-cli.test-helpers.ts";

/**
 * `nimbus stop` tells its callers by the exit code that the gateway refused, and names the running change on a
 * line of its own. The desktop app (Rust) and three PowerShell scripts read both, and none of them can import
 * the CLI: a change there that they do not follow would end an approved Terraform run.
 */

const read = (...path: string[]): string =>
  readFileSync(join(import.meta.dir, "..", "..", ...path), "utf8");
const TAURI = ["packages", "ui", "src-tauri"];
const PREFIX = "An approved change is running: ";

test("the refusal names the change on its first line", () => {
  expect(refusalText("Terraform apply, started 14:02").split("\n")[0]).toBe(REFUSED_LINE);
  expect(REFUSED_LINE.startsWith(PREFIX)).toBe(true);
});

test("the desktop app reads the CLI's exit code and that line", () => {
  const rust = read(...TAURI, "src", "supervisor_cli.rs");
  expect(rust).toContain(`pub const STOP_REFUSED_CODE: i32 = ${String(STOP_REFUSED_EXIT_CODE)};`);
  expect(rust).toContain(`const REFUSED_CHANGE: &str = "${PREFIX}";`);
});

test("so do the installers and the uninstaller for Windows", () => {
  const install = read("scripts", "install", "windows", "install.ps1");
  const uninstall = read("scripts", "install", "windows", "uninstall.ps1");
  const helper = read(...TAURI, "nsis", "nimbus-install-helper.ps1");
  const helperLib = read(...TAURI, "nsis", "nimbus-install-helper-lib.ps1");
  const code = String(STOP_REFUSED_EXIT_CODE);
  expect(install).toContain(`if ($global:LASTEXITCODE -ne ${code}) { return $null }`);
  expect(uninstall).toContain(`if ($global:LASTEXITCODE -eq ${code}) {`);
  expect(helper).toContain(`if ($code -eq ${code}) { throw (Get-NimbusStopRefusalText $said) }`);
  for (const script of [install, uninstall, helperLib]) {
    expect(script).toContain(`$_ -like "${PREFIX}*"`);
  }
});
