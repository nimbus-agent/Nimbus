import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ManagedInstall } from "./managed-install.ts";
import { scoopHandover } from "./scoop-handover.ts";

const install = (dir: string): ManagedInstall => ({
  manager: "scoop",
  program: join(dir, "scoop.ps1"),
  cli: join(dir, "nimbus.cmd"),
});

test("the command text is the same for every input; the inputs are environment variables", () => {
  const a = scoopHandover(install("one"), "1.0.0", true, 5, { SystemRoot: "W" });
  const b = scoopHandover(install("two'; evil"), "2.0.0", false, 6, { SystemRoot: "W" });
  expect(a.args).toEqual(b.args);
  expect(b.env).toMatchObject({
    NIMBUS_HANDOVER_CLI: join("two'; evil", "nimbus.cmd"),
    NIMBUS_HANDOVER_PID: "6",
    NIMBUS_HANDOVER_RESTART: "0",
  });
});

// Windows PowerShell exists only there. A child process plays the CLI, because the point is what
// happens after it has ended.
describe.skipIf(process.platform !== "win32")("the hand-over on Windows", () => {
  let dir: string;
  let did: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus handover "));
    did = join(dir, "did.txt");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("the update runs after the caller ended, then the gateway starts without the inputs", async () => {
    const version = join(dir, "version.txt");
    writeFileSync(version, "1.0.0\r\n");
    // As Scoop's own script: it ends with `exit`, which must not end the hand-over.
    writeFileSync(
      join(dir, "scoop.ps1"),
      `$alive = [bool](Get-Process -Id (Get-Content '${join(dir, "pid.txt")}') -ErrorAction SilentlyContinue)
Add-Content '${did}' "scoop $args caller=$alive"
if ($args.Count -eq 2) { Set-Content '${version}' '2.0.0' }
exit 0
`,
    );
    writeFileSync(
      join(dir, "nimbus.cmd"),
      `@echo off\r\nif "%1"=="--version" (type "${version}") else (echo nimbus %* pid=[%NIMBUS_HANDOVER_PID%]>>"${did}")\r\n`,
    );
    const caller = join(dir, "caller.ts");
    const cli = import.meta.dir.replaceAll("\\", "/");
    writeFileSync(
      caller,
      `import { writeFileSync } from "node:fs";
import { scoopHandover } from "${cli}/scoop-handover.ts";
import { runInherited } from "${cli}/script-update.ts";
writeFileSync(${JSON.stringify(join(dir, "pid.txt"))}, String(process.pid));
const install = ${JSON.stringify(install(dir))};
const c = scoopHandover({ ...install, manager: "scoop" }, "1.0.0", true, process.pid, process.env);
process.exit(await runInherited(c.command, c.args, c.env));
`,
    );
    const res = spawnSync(process.execPath, [caller], { stdio: "ignore", windowsHide: true });
    expect(res.status).toBe(0);

    const text = () => (existsSync(did) ? readFileSync(did, "utf8") : "");
    const until = Date.now() + 40_000;
    while (!text().includes("nimbus start") && Date.now() < until) await Bun.sleep(100);
    expect(text().trim().split(/\r?\n/)).toEqual([
      "scoop update caller=False",
      "scoop update nimbus caller=False",
      "nimbus start --no-wizard pid=[]",
    ]);
    // The PowerShell ends just after this; its folder must be free for the clean-up.
    await Bun.sleep(500);
  }, 60_000);
});
