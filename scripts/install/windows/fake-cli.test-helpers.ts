import { join } from "node:path";

/** What the CLI prints on a refused stop (`packages/cli/src/commands/stop.ts`). */
export const REFUSED_LINE = "An approved change is running: Terraform apply, started 14:02.";

/**
 * Writes a console program to `path` that prints `line` on stderr and exits with `code`: a stand-in for an
 * installed `nimbus.exe`. The .NET Framework compiler behind Windows PowerShell 5.1 builds it (PowerShell 7
 * cannot write an executable), so this is for Windows only.
 */
export async function writeFakeCli(path: string, code: number, line: string): Promise<void> {
  const source = `class P { static int Main() { System.Console.Error.WriteLine(${JSON.stringify(line)}); return ${String(code)}; } }`;
  const root = process.env["SystemRoot"] ?? "C:\\Windows";
  const home = join(root, "System32", "WindowsPowerShell", "v1.0");
  const proc = Bun.spawn(
    [
      join(home, "powershell.exe"),
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Add-Type -TypeDefinition '${source}' -OutputAssembly '${path.replaceAll("'", "''")}' -OutputType ConsoleApplication`,
    ],
    {
      // An inherited PowerShell 7 module path would hide 5.1's own modules.
      env: { ...process.env, PSModulePath: join(home, "Modules") },
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  const [stderr, exit] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exit !== 0) throw new Error(`the fake CLI was not built: ${stderr}`);
}
