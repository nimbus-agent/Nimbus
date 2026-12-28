import { afterAll, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  SANDBOX_CWD_ENV,
  SANDBOX_POLICY_ENV,
  type SandboxPolicy,
} from "../../../../src/platform/sandbox/sandbox-policy.ts";

/**
 * Stopping the `__nimbus-sandbox` role ends everything it started, for real: a child that ignores
 * the end of its input, and that child's own child. Linux ends them with the pid namespace and
 * Windows with the job objects; macOS has neither, so `darwin.ts` ends the child's process group.
 *
 * Whether a process lives is read from a file it keeps appending to, because its process id means
 * nothing outside a Linux pid namespace.
 */

const GATEWAY_ENTRY = resolve(import.meta.dir, "../../../../src/index.ts");
const HELPER_ENV = "NIMBUS_SANDBOX_HELPER_PATH";
const WIN_HELPER =
  process.env[HELPER_ENV] ??
  resolve(import.meta.dir, "../../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
const PLATFORM = process.platform;

function missingPrerequisite(): string | null {
  if (PLATFORM === "win32") return existsSync(WIN_HELPER) ? null : `no helper at ${WIN_HELPER}`;
  if (PLATFORM !== "linux") return null;
  return spawnSync("sh", ["-c", "command -v bwrap"]).status === 0 ? null : "no bwrap on PATH";
}

const MISSING = missingPrerequisite();
/** On CI a missing prerequisite fails instead of skipping: the two look the same in a summary. */
const RUN = MISSING === null || process.env["CI"] === "true";

const root = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-wrapper-stop-")));
const work = join(root, "work");
const main = join(work, "main");
const second = join(work, "second");
const scratchNote = join(work, "scratch");
let wrapper: ChildProcess | undefined;

afterAll(() => {
  wrapper?.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

/** The paths the child needs beside its own folder: Bun's, where the child is Bun. */
function runtimePaths(): string[] {
  const bin = dirname(process.execPath);
  if (PLATFORM === "win32") return [];
  return PLATFORM === "darwin" ? [bin, dirname(bin)] : [bin];
}

/** Appends to the file its first argument names for 30 s. */
const BEAT = `setInterval(() => require("node:fs").appendFileSync(process.argv[1], "x"), 50); setTimeout(() => process.exit(0), 30_000);`;

/** The arguments: its own file, the second process's file, that process's program, the scratch note. */
const START_SECOND = `const [second, program, scratchNote] = process.argv.slice(2);
require("node:fs").writeFileSync(scratchNote, process.env.TMPDIR ?? "");
require("node:child_process").spawn(process.execPath, ["-e", program, second], { stdio: "ignore" });`;

/**
 * A process that starts a second one; both keep appending to their own file for 30 s, whatever
 * happens to their input. PowerShell on Windows, because Bun cannot start in an AppContainer there
 * (see `childProcess` in `sandbox-wrapper-spawn.test.ts`, also for why no cmdlet is used).
 */
function childArgv(): string[] {
  if (PLATFORM !== "win32") {
    return [process.execPath, "-e", `${START_SECOND}\n${BEAT}`, main, second, BEAT, scratchNote];
  }
  const quoted = (s: string): string => `'${s.replaceAll("'", "''")}'`;
  const beat = (file: string): string =>
    `$end = [DateTime]::Now.AddSeconds(30); while ([DateTime]::Now -lt $end) { [IO.File]::AppendAllText(${quoted(file)}, 'x'); [Threading.Thread]::Sleep(50) }`;
  const flags = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"];
  const secondScript = join(work, "second.ps1");
  const mainScript = join(work, "main.ps1");
  writeFileSync(secondScript, beat(second));
  writeFileSync(
    mainScript,
    [
      `$info = [Diagnostics.ProcessStartInfo]::new('powershell.exe', ${quoted(`${flags.join(" ")} "${secondScript}"`)})`,
      "$info.UseShellExecute = $false; $info.CreateNoWindow = $true",
      "[void][Diagnostics.Process]::Start($info)",
      beat(main),
    ].join("\n"),
  );
  return ["powershell.exe", ...flags, mainScript];
}

const sizes = (): number[] =>
  [main, second].map((file) => (existsSync(file) ? statSync(file).size : 0));

describe.skipIf(!RUN)("stopping the sandbox wrapper", () => {
  it("the sandbox can start here", () => {
    expect(MISSING).toBeNull();
  });

  it("ends the child and what the child started", async () => {
    mkdirSync(work, { recursive: true });
    const policy: SandboxPolicy = {
      id: "com.nimbus.wrapper-test",
      permissions: {
        network: [],
        filesystem: { read: [work, ...runtimePaths()], write: [work] },
      },
    };
    wrapper = spawn(process.execPath, [GATEWAY_ENTRY, "__nimbus-sandbox", ...childArgv()], {
      env: {
        ...process.env,
        [HELPER_ENV]: WIN_HELPER,
        [SANDBOX_POLICY_ENV]: JSON.stringify(policy),
        [SANDBOX_CWD_ENV]: work,
      },
      stdio: "ignore",
      windowsHide: true,
    });
    for (let i = 0; i < 800 && sizes().includes(0); i += 1) await Bun.sleep(50);
    expect(sizes()).not.toContain(0);

    wrapper.kill("SIGTERM");
    // A second is far more than an ended process needs, and twenty beats of a living one.
    await Bun.sleep(1_000);
    const before = sizes();
    await Bun.sleep(1_000);
    expect(sizes()).toEqual(before);
    // Only macOS gives the child a scratch folder of the host's, and it goes too.
    if (PLATFORM === "darwin") expect(existsSync(readFileSync(scratchNote, "utf8"))).toBe(false);
  }, 60_000);
});
