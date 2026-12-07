import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Test support for `packages/ui/src-tauri/nsis/nimbus-install-helper.ps1` and the pure functions it
 * dot-sources from `nimbus-install-helper-lib.ps1` (Phase 9 slice 3b): extracts functions by name
 * from either file and runs them in Windows PowerShell 5.1 (on Windows) or pwsh (elsewhere, when
 * present). Only pure functions, or functions given temp-dir paths, are run; the helper's phases
 * never are.
 */

const NSIS_DIR = join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "nsis");
export const HELPER = join(NSIS_DIR, "nimbus-install-helper.ps1");
export const HELPER_LIB = join(NSIS_DIR, "nimbus-install-helper-lib.ps1");
export const helperSrc = existsSync(HELPER) ? readFileSync(HELPER, "utf8") : "";
export const helperLibSrc = existsSync(HELPER_LIB) ? readFileSync(HELPER_LIB, "utf8") : "";

const isWindows = process.platform === "win32";
// Windows PowerShell 5.1 is what the installer runs; elsewhere pwsh if present.
const psHost = isWindows ? Bun.which("powershell.exe") : Bun.which("pwsh");
export const noPowerShell = !psHost;

/** The text of `function NAME { ... }` from the helper or its lib (each name is in exactly one). */
export function extractFunction(name: string): string {
  const found = [helperSrc, helperLibSrc].filter((src) => src.includes(`function ${name} {`));
  if (found.length !== 1) {
    throw new Error(`${name} found in ${found.length} of nimbus-install-helper{,-lib}.ps1`);
  }
  const src = found[0] ?? "";
  const start = src.indexOf(`function ${name} {`);
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced braces`);
}

function psEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (isWindows) {
    // Point 5.1 at its own module root; an inherited pwsh PSModulePath shadows its modules.
    const systemRoot = process.env["SystemRoot"];
    if (!systemRoot) throw new Error("SystemRoot is unset; cannot locate Windows PowerShell 5.1");
    env["PSModulePath"] = join(systemRoot, "system32", "WindowsPowerShell", "v1.0", "Modules");
  }
  return env;
}

export interface PsRunner {
  /** Runs `body` after the named functions; returns the parsed JSON on stdout's last line. */
  run(functions: string[], body: string): Promise<unknown>;
  /** A fresh temp dir for this file's fixtures. */
  readonly scratch: string;
  dispose(): void;
}

export function createPsRunner(): PsRunner {
  const scratch = mkdtempSync(join(tmpdir(), "nimbus-install-helper-test-"));
  let seq = 0;
  return {
    scratch,
    dispose: () => rmSync(scratch, { recursive: true, force: true }),
    async run(functions, body) {
      const file = join(scratch, `t${++seq}.ps1`);
      const script = `$ErrorActionPreference = 'Stop'\n${functions.map(extractFunction).join("\n")}\n${body}\n`;
      writeFileSync(file, script, "utf8");
      const proc = Bun.spawn(
        [
          psHost ?? "pwsh",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          file,
        ],
        { env: psEnv(), stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) throw new Error(`PowerShell exited ${exitCode}: ${stderr}${stdout}`);
      const lines = stdout.trim().split(/\r?\n/);
      return JSON.parse(lines[lines.length - 1] ?? "null");
    },
  };
}

/** Runs a script file with `-File`, under the same host and module path as `createPsRunner`. */
export async function runPsFile(
  file: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [
      psHost ?? "pwsh",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      file,
      ...args,
    ],
    { env: { ...psEnv(), ...env }, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

/** A PowerShell single-quoted literal. */
export function q(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
