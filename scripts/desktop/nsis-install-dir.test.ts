import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, win32 } from "node:path";

/**
 * The Windows desktop installer must never install into the gateway's data root.
 *
 * Tauri's per-user NSIS default is `$LOCALAPPDATA\${PRODUCTNAME}` = `%LOCALAPPDATA%\Nimbus`, the
 * folder holding the gateway's data, extensions and sandbox (`packages/gateway/src/platform/
 * paths.ts`, `createWindowsPaths`). Every sandboxed Bun child may read the gateway executable's
 * folder (`packages/gateway/src/exec/exec-runtimes.ts`), so an app there exposes the data root to
 * every confined child. `packages/ui/src-tauri/nsis/installer-hooks.nsh` moves that default to
 * `%LOCALAPPDATA%\Programs\Nimbus`.
 */

const SRC_TAURI = join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri");
const LOCALAPPDATA = String.raw`C:\Users\owner\AppData\Local`;
/** The gateway's Windows data root: `join(LOCALAPPDATA, "Nimbus")` in `createWindowsPaths`. */
const DATA_ROOT = win32.join(LOCALAPPDATA, "Nimbus");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nsisConfig(): Record<string, unknown> {
  const conf: unknown = JSON.parse(
    readFileSync(join(SRC_TAURI, "tauri.windows.conf.json"), "utf8"),
  );
  const bundle = isRecord(conf) ? conf["bundle"] : undefined;
  const windows = isRecord(bundle) ? bundle["windows"] : undefined;
  const nsis = isRecord(windows) ? windows["nsis"] : undefined;
  return isRecord(nsis) ? nsis : {};
}

function hooksText(): string {
  const hooks = nsisConfig()["installerHooks"];
  if (typeof hooks !== "string") throw new Error("tauri.windows.conf.json sets no installerHooks");
  return readFileSync(join(SRC_TAURI, hooks), "utf8");
}

/** The value of `!define NAME "value"` in the hooks file, with `$LOCALAPPDATA` expanded. */
function defined(text: string, name: string): string {
  const m = new RegExp(`^!define ${name} "([^"]+)"$`, "m").exec(text);
  if (m?.[1] === undefined) throw new Error(`installer-hooks.nsh defines no ${name}`);
  return m[1].replace("$LOCALAPPDATA", LOCALAPPDATA);
}

/** True when `dir` is `target` or one of its ancestors (case-insensitive, as Windows is). */
function isSameOrAncestor(dir: string, target: string): boolean {
  const rel = win32.relative(dir.toLowerCase(), target.toLowerCase());
  return rel === "" || (!rel.startsWith("..") && !win32.isAbsolute(rel));
}

describe("the Windows desktop installer's install folder", () => {
  test("tauri.windows.conf.json wires an existing NSIS hooks file", () => {
    const hooks = nsisConfig()["installerHooks"];
    expect(typeof hooks).toBe("string");
    expect(existsSync(join(SRC_TAURI, String(hooks)))).toBe(true);
  });

  test("the install mode stays per-user, whose default the hooks replace", () => {
    // perMachine / both would default to Program Files through other code paths; this slice is
    // per-user (Tauri's default), so the setting must stay absent or "currentUser".
    const mode: unknown = nsisConfig()["installMode"];
    expect(mode === undefined || mode === "currentUser").toBe(true);
  });

  test("the hooks install to %LOCALAPPDATA%\\Programs\\Nimbus", () => {
    expect(defined(hooksText(), "NIMBUS_INSTALL_DIR")).toBe(
      win32.join(LOCALAPPDATA, "Programs", "Nimbus"),
    );
  });

  test("the folder the hooks move off is the gateway's data root", () => {
    expect(defined(hooksText(), "NIMBUS_DATA_ROOT")).toBe(DATA_ROOT);
  });

  test("the install folder is neither the data root nor a parent of it", () => {
    const install = defined(hooksText(), "NIMBUS_INSTALL_DIR");
    expect(isSameOrAncestor(install, DATA_ROOT)).toBe(false);
    // The guard itself can fail: Tauri's own default and $LOCALAPPDATA are both caught.
    expect(isSameOrAncestor(DATA_ROOT, DATA_ROOT)).toBe(true);
    expect(isSameOrAncestor(LOCALAPPDATA, DATA_ROOT)).toBe(true);
  });

  test("every $INSTDIR the hooks write is the Programs folder", () => {
    const writes = [...hooksText().matchAll(/StrCpy \$INSTDIR "([^"]+)"/g)].map((m) => m[1]);
    // The NSIS define reference `${NIMBUS_INSTALL_DIR}`, spelled without a template placeholder.
    expect(writes).toEqual([`$\{NIMBUS_INSTALL_DIR}`]);
  });

  test("both install paths are covered: the GUI init hook and the silent pre-install hook", () => {
    const text = hooksText();
    expect(text).toMatch(/^!define MUI_CUSTOMFUNCTION_GUIINIT NimbusGuiInit$/m);
    // The GUI downgrade check runs first (skipped when silent); the move off the data root is
    // the function's last statement.
    expect(text).toMatch(
      /^Function NimbusGuiInit\s+\$\{IfNot\} \$\{Silent\}[\s\S]*?\$\{EndIf\}\s+!insertmacro NIMBUS_MOVE_OFF_DATA_ROOT\s+FunctionEnd$/m,
    );
    // The macro moves only the data-root default (with or without a trailing separator).
    expect(text).toMatch(
      /!macro NIMBUS_MOVE_OFF_DATA_ROOT\s+\$\{If\} \$INSTDIR == "\$\{NIMBUS_DATA_ROOT\}"\s+\$\{OrIf\} \$INSTDIR == "\$\{NIMBUS_DATA_ROOT\}\\"\s+StrCpy \$INSTDIR "\$\{NIMBUS_INSTALL_DIR\}"/,
    );
    // Tauri calls SetOutPath $INSTDIR before this hook, so the hook must set it again.
    expect(text).toMatch(
      /!macro NSIS_HOOK_PREINSTALL\s+\$\{If\} \$\{Silent\}\s+!insertmacro NIMBUS_MOVE_OFF_DATA_ROOT\s+SetOutPath \$INSTDIR/,
    );
  });
});

/** The body of `!macro NAME ...` up to its `!macroend`. */
function macroBody(text: string, name: string): string {
  const m = new RegExp(`^!macro ${name}\\b[^\\n]*\\n([\\s\\S]*?)^!macroend$`, "m").exec(text);
  if (m?.[1] === undefined) throw new Error(`installer-hooks.nsh defines no macro ${name}`);
  return m[1];
}

/** The body of `Function NAME` up to its `FunctionEnd`. */
function functionBody(text: string, name: string): string {
  const m = new RegExp(`^Function ${name}\\n([\\s\\S]*?)^FunctionEnd$`, "m").exec(text);
  if (m?.[1] === undefined) throw new Error(`installer-hooks.nsh defines no function ${name}`);
  return m[1];
}

function bundleConfig(): Record<string, unknown> {
  const conf: unknown = JSON.parse(
    readFileSync(join(SRC_TAURI, "tauri.windows.conf.json"), "utf8"),
  );
  const bundle = isRecord(conf) ? conf["bundle"] : undefined;
  return isRecord(bundle) ? bundle : {};
}

const HELPER = "nimbus-install-helper.ps1";

describe("the Windows installer runs the install helper (Phase 9 slice 3b)", () => {
  test("Tauri's own downgrade check is on (silent, passive and update modes)", () => {
    const windows = bundleConfig()["windows"];
    expect(isRecord(windows) ? windows["allowDowngrades"] : undefined).toBe(false);
  });

  test("the helper is a bundle resource installed beside the app, for the uninstaller", () => {
    const resources = bundleConfig()["resources"];
    expect(isRecord(resources) ? resources[`nsis/${HELPER}`] : undefined).toBe(HELPER);
    expect(existsSync(join(SRC_TAURI, "nsis", HELPER))).toBe(true);
  });

  test("NIMBUS_HOOKS_DIR is the hooks file's folder, defined at top level", () => {
    const text = hooksText();
    const topLevel = text
      .replace(/^!macro [\s\S]*?^!macroend$/gm, "")
      .replace(/^Function [\s\S]*?^FunctionEnd$/gm, "");
    expect(topLevel).toMatch(/^!define NIMBUS_HOOKS_DIR "\$\{__FILEDIR__\}"$/m);
  });

  test("the install hooks extract the helper from the hooks folder, which holds it", () => {
    const body = macroBody(hooksText(), "NIMBUS_RUN_BUNDLED_HELPER");
    expect(body).toMatch(/^\s*InitPluginsDir$/m);
    const file =
      /^\s*File "\/oname=\$PLUGINSDIR\\([^"]+)" "\$\{NIMBUS_HOOKS_DIR\}\\([^"]+)"$/m.exec(body);
    expect(file?.[1]).toBe(HELPER);
    expect(file?.[2]).toBe(HELPER);
    // ${NIMBUS_HOOKS_DIR} is the folder of the hooks file the conf names.
    const hooks = String(nsisConfig()["installerHooks"]);
    expect(existsSync(join(SRC_TAURI, hooks, "..", String(file?.[2])))).toBe(true);
    expect(body).toMatch(
      /!insertmacro NIMBUS_EXEC_HELPER "\$PLUGINSDIR\\nimbus-install-helper\.ps1" \$\{PHASE\} ""/,
    );
  });

  test("pre-install moves off the data root before it runs the helper", () => {
    const body = macroBody(hooksText(), "NSIS_HOOK_PREINSTALL");
    const move = body.indexOf("!insertmacro NIMBUS_MOVE_OFF_DATA_ROOT");
    const helper = body.indexOf("!insertmacro NIMBUS_RUN_BUNDLED_HELPER PreInstall");
    expect(move).toBeGreaterThanOrEqual(0);
    expect(helper).toBeGreaterThan(move);
  });

  test("post-install runs the PostInstall phase", () => {
    expect(macroBody(hooksText(), "NSIS_HOOK_POSTINSTALL")).toMatch(
      /^\s*!insertmacro NIMBUS_RUN_BUNDLED_HELPER PostInstall$/m,
    );
  });

  test("pre-uninstall runs the installed helper, with -Update only in update mode", () => {
    const body = macroBody(hooksText(), "NSIS_HOOK_PREUNINSTALL");
    // NSIS forbids File in an uninstaller: the helper is the copy installed as a resource.
    expect(body).not.toMatch(/^\s*File\s/m);
    expect(body).toMatch(/\$\{If\} \$\{FileExists\} "\$INSTDIR\\nimbus-install-helper\.ps1"/);
    const exec =
      '!insertmacro NIMBUS_EXEC_HELPER "$INSTDIR\\nimbus-install-helper.ps1" PreUninstall';
    expect(body).toMatch(
      new RegExp(
        String.raw`\$\{If\} \$UpdateMode = 1\s+${escapeRegExp(exec)} "-Update"\s+\$\{Else\}\s+${escapeRegExp(exec)} ""\s+\$\{EndIf\}`,
      ),
    );
    expect(body.match(/-Update/g)?.length).toBe(1);
  });

  test("every MessageBox answers itself in a silent run", () => {
    const boxes = hooksText()
      .split("\n")
      .filter((line) => /\bMessageBox\b/.test(line) && !line.trim().startsWith(";"));
    expect(boxes.length).toBeGreaterThanOrEqual(3);
    for (const line of boxes) expect(line).toMatch(/\/SD IDOK\s*$/);
  });

  test("the GUI path refuses a downgrade from the installer's own file version", () => {
    const body = functionBody(hooksText(), "NimbusGuiInit");
    expect(body).toMatch(
      /ReadRegStr \$\w+ HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Nimbus" "DisplayVersion"/,
    );
    expect(body).toMatch(/\$\{GetFileVersion\} "\$EXEPATH" \$\w+/);
    // Direction: the installed core (DisplayVersion cut at its first "-") is the FIRST operand
    // and the installer's own file version the SECOND, so result 1 means "installed is newer".
    const disp = /ReadRegStr (\$\w+) HKCU "[^"]+" "DisplayVersion"/.exec(body)?.[1];
    const own = /\$\{GetFileVersion\} "\$EXEPATH" (\$\w+)/.exec(body)?.[1];
    expect(disp).toBeDefined();
    expect(own).toBeDefined();
    const d = escapeRegExp(String(disp));
    const cut = new RegExp(
      String.raw`StrCpy (\$\w+) ${d} 1 (\$\w+)[\s\S]*?\$\{OrIf\} \1 == "-"`,
    ).exec(body);
    expect(cut).not.toBeNull();
    const core = new RegExp(
      String.raw`StrCpy (\$\w+) ${d} ${escapeRegExp(String(cut?.[2]))}\n`,
    ).exec(body)?.[1];
    expect(core).toBeDefined();
    expect(body).toMatch(
      new RegExp(
        String.raw`\$\{VersionCompare\} ${escapeRegExp(String(core))} ${escapeRegExp(String(own))} (\$\w+)\s+\$\{If\} \1 = 1\s`,
      ),
    );
    expect(body).toMatch(
      /MessageBox MB_ICONSTOP "A newer Nimbus \(\$\w+\) is installed\. This installer is \$\w+; install Nimbus \$\w+ or newer instead\." \/SD IDOK/,
    );
    expect(body).toMatch(/^\s*Quit$/m);
    // Compiled at the template's line 32: neither ${VERSION} nor the Tauri plugin exists yet.
    // The NSIS define reference, spelled without a template placeholder (as above).
    expect(body).not.toContain(`$\{VERSION}`);
    expect(body).not.toContain("nsis_tauri_utils");
    expect(body.indexOf("Quit")).toBeLessThan(body.indexOf("NIMBUS_MOVE_OFF_DATA_ROOT"));
  });

  test("the helper runs under 64-bit Windows PowerShell and stops the installer on refusal", () => {
    const body = macroBody(hooksText(), "NIMBUS_EXEC_HELPER");
    expect(body).toMatch(
      /\$\{If\} \$\{RunningX64\}\s+StrCpy (\$\w+) "\$WINDIR\\Sysnative\\WindowsPowerShell\\v1\.0\\powershell\.exe"\s+\$\{Else\}\s+StrCpy \1 "\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe"\s+\$\{EndIf\}/,
    );
    // A hung helper (or a stuck msiexec) returns "timeout" after 15 minutes: the failure branch.
    const exec = /nsExec::ExecToStack \/TIMEOUT=900000 '([^']+)'/.exec(body)?.[1];
    expect(exec).toBeDefined();
    expect(exec).toMatch(
      /^"\$\w+" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\$\{SCRIPT\}" -Phase \$\{PHASE\} \$\{EXTRA\} -InstallerVersion "\$\{VERSION\}" -InstDir "\$\w+"$/,
    );
    // A trailing backslash would escape -InstDir's closing quote.
    expect(body).toMatch(/StrCpy \$\w+ \$INSTDIR\s/);
    expect(body).toMatch(/\$\{If\} \$\w+ == "\\"\s+StrCpy (\$\w+) \1 -1/);
    // A drive root (`C:\` stripped to `C:`, which is drive-relative) is passed as `C:\.`.
    expect(body).toMatch(
      /StrLen (\$\w+) (\$\w+)\s+StrCpy (\$\w+) \2 1 1\s+\$\{If\} \1 = 2\s+\$\{AndIf\} \3 == ":"\s+StrCpy \2 "\2\\\."\s+\$\{EndIf\}/,
    );
    expect(body).toMatch(
      /\$\{If\} \$\w+ == "3"\s+MessageBox MB_ICONSTOP "\$\w+" \/SD IDOK\s+SetErrorLevel 3\s+Abort/,
    );
  });

  test("a failed helper names the phase's job: uninstalling, or preparing for an install", () => {
    const body = macroBody(hooksText(), "NIMBUS_EXEC_HELPER");
    expect(body).toMatch(
      /\$\{ElseIf\} \$\w+ != "0"\s+!if "\$\{PHASE\}" == "PreUninstall"\s+MessageBox MB_ICONSTOP "Nimbus could not be uninstalled: \$\w+\. Log: \$TEMP\\nimbus-desktop-install\.log" \/SD IDOK\s+!else\s+MessageBox MB_ICONSTOP "Nimbus setup could not prepare this computer: \$\w+\. Log: \$TEMP\\nimbus-desktop-install\.log" \/SD IDOK\s+!endif\s+SetErrorLevel 2\s+Abort/,
    );
  });

  test("an nsExec timeout gets its own box, saying the helper may still be running", () => {
    const body = macroBody(hooksText(), "NIMBUS_EXEC_HELPER");
    // nsExec returns the string "timeout" in place of an exit code after /TIMEOUT.
    const exitVar = /nsExec::ExecToStack [^\n]+\n\s+Pop (\$\w+)/.exec(body)?.[1];
    expect(exitVar).toBeDefined();
    const v = escapeRegExp(String(exitVar));
    const timeout = new RegExp(
      String.raw`\$\{If\} ${v} == "timeout"\s+!if "\$\{PHASE\}" == "PreUninstall"\s+MessageBox MB_ICONSTOP "Nimbus uninstall timed out after 15 minutes; the install helper may still be running\. Log: \$TEMP\\nimbus-desktop-install\.log" \/SD IDOK\s+!else\s+MessageBox MB_ICONSTOP "Nimbus setup timed out after 15 minutes; the install helper may still be running\. Log: \$TEMP\\nimbus-desktop-install\.log" \/SD IDOK\s+!endif\s+SetErrorLevel 2\s+Abort\s+\$\{EndIf\}`,
    );
    expect(body).toMatch(timeout);
    // It comes before the generic failure branch, which would otherwise print "exited with timeout".
    expect(body.indexOf('== "timeout"')).toBeLessThan(body.indexOf('!= "0"'));
    // The 15 minutes in the text is the /TIMEOUT value.
    expect(body).toContain("/TIMEOUT=900000");
  });
});

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("the Windows uninstaller forgets the first launch", () => {
  test("a non-update uninstall deletes the app's first-run marker", () => {
    // Tauri's app_config_dir() on Windows is %APPDATA%\<identifier>; the marker's name is
    // autostart.rs's MARKER. Both are read from source, so a rename here cannot drift.
    const conf: unknown = JSON.parse(readFileSync(join(SRC_TAURI, "tauri.conf.json"), "utf8"));
    const identifier = isRecord(conf) ? conf["identifier"] : undefined;
    expect(typeof identifier).toBe("string");
    const autostart = readFileSync(join(SRC_TAURI, "src", "autostart.rs"), "utf8");
    const marker = /^const MARKER: &str = "([^"]+)";$/m.exec(autostart)?.[1];
    expect(marker).toBeDefined();
    const target = win32.join("$APPDATA", String(identifier), String(marker));
    const hook = /!macro NSIS_HOOK_POSTUNINSTALL\s+([\s\S]*?)!macroend/.exec(hooksText())?.[1];
    expect(hook).toBeDefined();
    expect(hook).toMatch(/^\s*\$\{If\} \$UpdateMode <> 1\s+SetShellVarContext current\s+Delete "/);
    expect(hook).toContain(`Delete "${target}"`);
  });
});
