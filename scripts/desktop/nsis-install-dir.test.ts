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
const HELPER_LIB = "nimbus-install-helper-lib.ps1";

describe("the Windows installer runs the install helper (Phase 9 slice 3b)", () => {
  test("Tauri's own downgrade check is off: the hooks refuse every downgrade but a rollback", () => {
    const windows = bundleConfig()["windows"];
    expect(isRecord(windows) ? windows["allowDowngrades"] : undefined).toBe(true);
  });

  test("the helper and its lib are bundle resources installed beside the app", () => {
    const resources = bundleConfig()["resources"];
    for (const name of [HELPER, HELPER_LIB]) {
      expect(isRecord(resources) ? resources[`nsis/${name}`] : undefined).toBe(name);
      expect(existsSync(join(SRC_TAURI, "nsis", name))).toBe(true);
    }
  });

  test("NIMBUS_HOOKS_DIR is the hooks file's folder, defined at top level", () => {
    const text = hooksText();
    const topLevel = text
      .replace(/^!macro [\s\S]*?^!macroend$/gm, "")
      .replace(/^Function [\s\S]*?^FunctionEnd$/gm, "");
    expect(topLevel).toMatch(/^!define NIMBUS_HOOKS_DIR "\$\{__FILEDIR__\}"$/m);
  });

  test("the install hooks extract the helper and its lib from the hooks folder", () => {
    const body = macroBody(hooksText(), "NIMBUS_RUN_BUNDLED_HELPER");
    expect(body).toMatch(/^\s*InitPluginsDir$/m);
    const files = [
      ...body.matchAll(
        /^\s*File "\/oname=\$PLUGINSDIR\\([^"]+)" "\$\{NIMBUS_HOOKS_DIR\}\\([^"]+)"$/gm,
      ),
    ];
    // The helper dot-sources the lib from its own folder, so both land in $PLUGINSDIR.
    expect(files.map((f) => [f[1], f[2]])).toEqual([
      [HELPER, HELPER],
      [HELPER_LIB, HELPER_LIB],
    ]);
    // ${NIMBUS_HOOKS_DIR} is the folder of the hooks file the conf names.
    const hooks = String(nsisConfig()["installerHooks"]);
    for (const f of files) {
      expect(existsSync(join(SRC_TAURI, hooks, "..", String(f[2])))).toBe(true);
    }
    expect(body).toMatch(
      /!insertmacro NIMBUS_EXEC_HELPER "\$PLUGINSDIR\\nimbus-install-helper\.ps1" \$\{PHASE\} "\$\{EXTRA\}"/,
    );
  });

  test("pre-install moves off the data root before it runs the helper", () => {
    const body = macroBody(hooksText(), "NSIS_HOOK_PREINSTALL");
    const move = body.indexOf("!insertmacro NIMBUS_MOVE_OFF_DATA_ROOT");
    const helper = body.indexOf('!insertmacro NIMBUS_RUN_BUNDLED_HELPER PreInstall "$R5"');
    expect(move).toBeGreaterThanOrEqual(0);
    expect(helper).toBeGreaterThan(move);
  });

  test("post-install runs the PostInstall phase", () => {
    expect(macroBody(hooksText(), "NSIS_HOOK_POSTINSTALL")).toMatch(
      /^\s*!insertmacro NIMBUS_RUN_BUNDLED_HELPER PostInstall ""$/m,
    );
  });

  test("pre-uninstall runs the installed helper, with -Update only in update mode", () => {
    const body = macroBody(hooksText(), "NSIS_HOOK_PREUNINSTALL");
    // NSIS forbids File in an uninstaller: the helper is the copy installed as a resource.
    expect(body).not.toMatch(/^\s*File\s/m);
    // Either file missing (a 3a-era install has neither) skips, as a missing helper always did.
    expect(body).toMatch(
      /^\s*\$\{If\} \$\{FileExists\} "\$INSTDIR\\nimbus-install-helper\.ps1"\n\s*\$\{AndIf\} \$\{FileExists\} "\$INSTDIR\\nimbus-install-helper-lib\.ps1"\n/m,
    );
    expect(body).toMatch(/\$\{Else\}\s+DetailPrint "[^"]*skipping PreUninstall"\s+\$\{EndIf\}\s*$/);
    const exec =
      '!insertmacro NIMBUS_EXEC_HELPER "$INSTDIR\\nimbus-install-helper.ps1" PreUninstall';
    expect(body).toMatch(
      new RegExp(
        String.raw`\$\{If\} \$UpdateMode = 1\s+${escapeRegExp(exec)} "-Update"\s+\$\{Else\}\s+${escapeRegExp(exec)} ""\s+\$\{EndIf\}`,
      ),
    );
    expect(body.match(/-Update/g)?.length).toBe(1);
  });

  test("every MessageBox answers itself in a silent run, and a question answers No", () => {
    const boxes = hooksText()
      .split("\n")
      .filter((line) => /\bMessageBox\b/.test(line) && !line.trim().startsWith(";"));
    expect(boxes.length).toBeGreaterThanOrEqual(4);
    for (const line of boxes) {
      if (/\bMB_YESNO\b/.test(line)) expect(line).toMatch(/" \/SD IDNO IDYES`$/);
      else expect(line).toMatch(/\/SD IDOK\s*$/);
    }
    expect(boxes.filter((line) => /\bMB_YESNO\b/.test(line)).length).toBe(1);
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

  test("an install-phase failure stops setup: a timeout box first, then the generic box", () => {
    const { exitVar, msgVar, install } = execArms();
    const v = escapeRegExp(exitVar);
    const m = escapeRegExp(msgVar);
    // nsExec returns the string "timeout" in place of an exit code after /TIMEOUT.
    expect(install).toMatch(
      new RegExp(
        String.raw`\$\{If\} ${v} == "timeout"\s+MessageBox MB_ICONSTOP "Nimbus setup timed out after 15 minutes; the install helper may still be running\. Log: \$TEMP\\nimbus-desktop-install\.log" \/SD IDOK\s+SetErrorLevel 2\s+Abort\s+\$\{EndIf\}`,
      ),
    );
    expect(install).toMatch(
      new RegExp(
        String.raw`\$\{ElseIf\} ${v} != "0"\s+MessageBox MB_ICONSTOP "Nimbus setup could not prepare this computer: ${m}\. Log: \$TEMP\\nimbus-desktop-install\.log" \/SD IDOK\s+SetErrorLevel 2\s+Abort`,
      ),
    );
    // The timeout box comes before the generic one, which would print "exited with timeout".
    expect(install.indexOf('== "timeout"')).toBeLessThan(install.indexOf('!= "0"'));
    expect(install).not.toMatch(/MB_YESNO|IDYES/);
    // The 15 minutes in the text is the /TIMEOUT value.
    expect(macroBody(hooksText(), "NIMBUS_EXEC_HELPER")).toContain("/TIMEOUT=900000");
  });

  // A Group Policy execution policy or Constrained Language Mode fails the helper on every run;
  // the owner must still be able to uninstall.
  test("a PreUninstall failure asks whether to uninstall anyway; a silent run answers No", () => {
    const { exitVar, msgVar, uninstall } = execArms();
    const v = escapeRegExp(exitVar);
    const m = escapeRegExp(msgVar);
    // Any failure (an exit code other than 0, nsExec's "error" or "timeout") reaches the
    // question; a timeout names itself in the message.
    expect(uninstall).toMatch(
      new RegExp(
        String.raw`^\s*\$\{If\} ${v} != "0"\n\s*\$\{If\} ${v} == "timeout"\n\s*StrCpy ${m} "the install helper timed out after 15 minutes and may still be running"\n\s*\$\{EndIf\}\n`,
        "m",
      ),
    );
    // Yes goes on; No (and /S, through /SD IDNO) sets error level 2 and aborts.
    expect(uninstall).toMatch(
      new RegExp(
        String.raw`\$\{If\} \$\{Cmd\} \`MessageBox MB_YESNO\|MB_ICONEXCLAMATION "Nimbus could not stop cleanly before uninstalling: ${m}\. Log: \$TEMP\\nimbus-desktop-install\.log\$\\r\$\\n\$\\r\$\\nContinue uninstalling anyway\?" \/SD IDNO IDYES\`\n\s*DetailPrint "[^"\n]*"\n\s*\$\{Else\}\n\s*SetErrorLevel 2\n\s*Abort\n\s*\$\{EndIf\}`,
      ),
    );
    // No other way out of the uninstall arm: no stop box, no refusal, no unconditional abort.
    expect(uninstall.match(/\bAbort\b/g)?.length).toBe(1);
    expect(uninstall).not.toMatch(/MB_ICONSTOP|SetErrorLevel 3/);
  });
});

/** The PreUninstall arm (`!if`) and the install-phase arm (`!else`) of NIMBUS_EXEC_HELPER. */
function execArms(): { exitVar: string; msgVar: string; uninstall: string; install: string } {
  const body = macroBody(hooksText(), "NIMBUS_EXEC_HELPER");
  // nsExec pushes the exit code (or "timeout" / "error"), then the output.
  const pops = /nsExec::ExecToStack [^\n]+\n\s+Pop (\$\w+)\n\s+Pop (\$\w+)/.exec(body);
  const arms =
    /^\s*!if "\$\{PHASE\}" == "PreUninstall"\n([\s\S]*?)^\s*!else\n([\s\S]*?)^\s*!endif$/m.exec(
      body,
    );
  if (!pops?.[1] || !pops[2] || arms?.[1] === undefined || arms[2] === undefined) {
    throw new Error("NIMBUS_EXEC_HELPER has no exit/output pops or no PreUninstall/install arms");
  }
  return { exitVar: pops[1], msgVar: pops[2], uninstall: arms[1], install: arms[2] };
}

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
