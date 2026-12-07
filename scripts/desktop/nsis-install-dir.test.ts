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
    expect(text).toMatch(
      /^Function NimbusGuiInit\s+!insertmacro NIMBUS_MOVE_OFF_DATA_ROOT\s+FunctionEnd$/m,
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
