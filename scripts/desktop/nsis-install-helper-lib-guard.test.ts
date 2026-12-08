import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HELPER, helperSrc, runPsFile, noPowerShell as skip } from "./nsis-install-helper-ps.ts";

/**
 * The install helper stops with exit 1 and one clear line when its lib is missing or cannot be
 * loaded (Phase 9 slice 3b). These tests RUN a copy of the helper, so why they cannot reach real
 * machine state:
 * - the copy sits in a temp dir with no lib, or a lib that does not parse, so no lib function
 *   exists; the helper's first step after loading (ConvertTo-NimbusInstDir, a lib function) runs
 *   before any action, so even a broken guard fails there, before any process, registry or file;
 * - every path the helper derives (LOCALAPPDATA, APPDATA, TEMP, TMP, -InstDir) points into the
 *   temp dir as a second fence.
 */

setDefaultTimeout(30_000);
const scratch = mkdtempSync(join(tmpdir(), "nimbus-install-helper-guard-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const MISSING =
  "Nimbus setup is incomplete: nimbus-install-helper-lib.ps1 is missing next to the helper.";

async function runCopy(name: string, lib: string | null): Promise<{ code: number; out: string }> {
  const dir = join(scratch, name);
  const fake = join(dir, "fake-profile");
  mkdirSync(fake, { recursive: true });
  const copy = join(dir, "nimbus-install-helper.ps1");
  copyFileSync(HELPER, copy);
  if (lib !== null) writeFileSync(join(dir, "nimbus-install-helper-lib.ps1"), lib, "utf8");
  const r = await runPsFile(
    copy,
    ["-Phase", "PreUninstall", "-InstallerVersion", "0.0.1", "-InstDir", join(dir, "inst")],
    { LOCALAPPDATA: fake, APPDATA: fake, TEMP: fake, TMP: fake },
  );
  return { code: r.code, out: r.stdout };
}

describe.skipIf(skip)("nimbus-install-helper.ps1 without a usable lib", () => {
  test("a missing lib: exit 1 and exactly the missing-lib line", async () => {
    const r = await runCopy("missing", null);
    expect(r.code).toBe(1);
    expect(r.out.trim()).toBe(MISSING);
  });

  test("a lib that does not parse: exit 1 and one could-not-be-loaded line", async () => {
    const r = await runCopy("broken", "function Broken {\n  if ($true) {\n");
    expect(r.code).toBe(1);
    const lines = r.out.trim().split(/\r?\n/);
    expect(lines.length).toBe(1);
    expect(lines[0]).toStartWith(
      "Nimbus setup is incomplete: nimbus-install-helper-lib.ps1 could not be loaded: ",
    );
  });
});

describe("the lib guard's shape", () => {
  test("the guard runs before the dot-source, which is wrapped under Stop", () => {
    const guard = helperSrc.indexOf("if (-not (Test-Path -LiteralPath $NimbusLib -PathType Leaf))");
    const dot = helperSrc.indexOf("try { . $NimbusLib } catch {");
    expect(guard).toBeGreaterThan(helperSrc.indexOf("param("));
    expect(dot).toBeGreaterThan(guard);
    expect(helperSrc.slice(guard, dot)).toContain("$ErrorActionPreference = 'Stop'");
    expect(dot).toBeLessThan(helperSrc.indexOf("\nfunction "));
  });
});
