import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";

import type { InstallShape } from "./install-shape.ts";
import type { FetchLike } from "./release-download.ts";
import { sha256Hex, sha256sumsSignedDigest } from "./release-signature.ts";
import {
  runInherited,
  runScriptUpdate,
  type ScriptUpdateDeps,
  scriptCommand,
} from "./script-update.ts";

const BASE = "https://example.test/o/r";
const TAG = "v12.7.0";
const SCRIPT = new TextEncoder().encode("#!/bin/sh\necho installing\n");

const linux: InstallShape = {
  platform: "linux",
  execPath: "/home/u/.local/bin/nimbus",
  appImage: undefined,
  home: "/home/u",
  localAppData: undefined,
};

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const der = publicKey.export({ format: "der", type: "spki" });
const PUB = Buffer.from(der.subarray(der.length - 32)).toString("base64");

interface Release {
  sums?: Uint8Array;
  sig?: string | null;
  script?: Uint8Array;
}

function release(over: Release = {}): { fetch: FetchLike; asked: string[] } {
  const sums =
    over.sums ??
    new TextEncoder().encode(
      `${sha256Hex(SCRIPT)}  install.sh\n${sha256Hex(SCRIPT)}  install.ps1\n${"0".repeat(64)}  x\n`,
    );
  const sig =
    over.sig === undefined
      ? sign(null, sha256sumsSignedDigest(TAG, sums), privateKey).toString("base64")
      : over.sig;
  const files: Record<string, Uint8Array | null> = {
    SHA256SUMS: sums,
    "SHA256SUMS.sig": sig === null ? null : new TextEncoder().encode(sig),
    "install.sh": over.script ?? SCRIPT,
    "install.ps1": over.script ?? SCRIPT,
  };
  const asked: string[] = [];
  const fetch: FetchLike = async (url) => {
    asked.push(url);
    if (url === `${BASE}/releases/latest`) {
      return new Response(null, {
        status: 302,
        headers: { location: `${BASE}/releases/tag/${TAG}` },
      });
    }
    const name = url.split("/").pop() ?? "";
    const body = files[name];
    return body === null || body === undefined
      ? new Response("missing", { status: 404 })
      : new Response(body);
  };
  return { fetch, asked };
}

interface Harness {
  deps: ScriptUpdateDeps;
  runs: { command: string; args: readonly string[]; env: Record<string, string | undefined> }[];
  lines: string[];
  events: string[];
  scriptSeen: { body?: string; sums?: string };
}

function harness(
  over: Partial<ScriptUpdateDeps> & {
    release?: Release;
    pid?: number;
    alive?: () => boolean;
    refuses?: boolean;
  } = {},
  exitCodes: number[] = [0, 0],
): Harness {
  const runs: Harness["runs"] = [];
  const lines: string[] = [];
  const events: string[] = [];
  const scriptSeen: Harness["scriptSeen"] = {};
  const codes = [...exitCodes];
  const { fetch } = release(over.release);
  const deps: ScriptUpdateDeps = {
    shape: linux,
    currentVersion: "12.6.0",
    source: { base: BASE, fetch },
    publicKey: PUB,
    gateway: {
      runningPid: async () => over.pid,
      stop: async () => {
        events.push("stop");
        return over.refuses !== true;
      },
      isAlive: over.alive ?? (() => false),
    },
    run: async (command, args, env) => {
      runs.push({ command, args, env: { ...env } });
      events.push(`run ${command}`);
      if (args[0]?.endsWith("install.sh")) {
        scriptSeen.body = readFileSync(args[0], "utf8");
        const at = args.indexOf("--checksums-file");
        scriptSeen.sums = readFileSync(args[at + 1] ?? "", "utf8");
      }
      return codes.shift() ?? 0;
    },
    confirm: async () => true,
    log: (l) => lines.push(l),
    env: {},
    sleep: async () => {},
    stopWaitMs: 50,
    ...over,
  };
  return { deps, runs, lines, events, scriptSeen };
}

describe("runScriptUpdate", () => {
  test("verifies, stops the gateway, runs the script with the verified checksums, restarts", async () => {
    const h = harness({ pid: 4242 });
    expect(await runScriptUpdate(h.deps)).toBe(0);
    expect(h.events).toEqual(["stop", "run /bin/sh", "run /home/u/.local/bin/nimbus"]);
    expect(h.runs[0]?.args).toEqual([
      expect.stringMatching(/install\.sh$/),
      "--from-release",
      "12.7.0",
      "--yes",
      "--checksums-file",
      expect.stringMatching(/SHA256SUMS$/),
    ]);
    expect(h.scriptSeen.body).toBe(new TextDecoder().decode(SCRIPT));
    expect(h.scriptSeen.sums).toContain("install.sh");
    expect(h.runs[1]?.args).toEqual(["start", "--no-wizard"]);
    expect(h.lines.at(-1)).toBe("Updated to 12.7.0.");
  });

  test("leaves a stopped gateway stopped", async () => {
    const h = harness();
    expect(await runScriptUpdate(h.deps)).toBe(0);
    expect(h.events).toEqual(["run /bin/sh"]);
  });

  test("an up-to-date install runs nothing", async () => {
    const h = harness({ currentVersion: "12.7.0" });
    expect(await runScriptUpdate(h.deps)).toBe(0);
    expect(h.runs).toEqual([]);
    expect(h.lines).toContain("Nimbus is up to date.");
  });

  test("a no at the prompt runs nothing", async () => {
    const h = harness({ confirm: async () => false });
    expect(await runScriptUpdate(h.deps)).toBe(0);
    expect(h.runs).toEqual([]);
  });

  for (const [name, rel] of [
    ["a release without SHA256SUMS.sig", { sig: null }],
    ["a bad signature", { sig: Buffer.alloc(64).toString("base64") }],
    ["a script that does not match", { script: new TextEncoder().encode("#!/bin/sh\nrm -rf ~\n") }],
  ] as const) {
    test(`${name} runs nothing and stops nothing`, async () => {
      const h = harness({ pid: 7, release: rel });
      expect(await runScriptUpdate(h.deps)).toBe(1);
      expect(h.events).toEqual([]);
    });
  }

  test("a gateway that will not stop aborts before the script", async () => {
    const h = harness({ pid: 7, alive: () => true });
    expect(await runScriptUpdate(h.deps)).toBe(1);
    expect(h.events).toEqual(["stop"]);
  });

  test("a gateway that refuses to stop is not waited for: nothing is installed", async () => {
    let looks = 0;
    const alive = (): boolean => {
      looks += 1;
      return true;
    };
    const h = harness({ pid: 7, alive, refuses: true });
    expect(await runScriptUpdate(h.deps)).toBe(1);
    expect(h.events).toEqual(["stop"]);
    expect(h.lines.at(-1)).toBe("Nothing was installed.");
    expect(looks).toBe(0);
  });

  test("a gateway this process could not start again is left running, and nothing is installed", async () => {
    const h = harness({ pid: 7 });
    h.deps.gateway.restartRefusal = async () => "Only systemd can start it.";
    expect(await runScriptUpdate(h.deps)).toBe(1);
    expect(h.events).toEqual([]);
    expect(h.lines.join("\n")).toContain("Only systemd can start it.");
    expect(h.lines.join("\n")).toContain("Nothing was installed");
  });

  test("a failed script is reported with its exit code and nothing is restarted", async () => {
    const h = harness({ pid: 7 }, [3]);
    expect(await runScriptUpdate(h.deps)).toBe(3);
    expect(h.events).toEqual(["stop", "run /bin/sh"]);
  });

  test("a failed restart is not reported as a clean update", async () => {
    const h = harness({ pid: 7 }, [0, 2]);
    expect(await runScriptUpdate(h.deps)).toBe(2);
    expect(h.lines.at(-1)).toContain("did not start again");
  });

  test("a shape with no install directory refuses before any download", async () => {
    const h = harness({ shape: { ...linux, home: "" } });
    expect(await runScriptUpdate(h.deps)).toBe(1);
    expect(h.lines.at(-1)).toContain("Cannot name the install directory");
    expect(h.runs).toEqual([]);
  });

  test("Windows downloads and runs install.ps1 under Windows PowerShell", async () => {
    const win: InstallShape = {
      platform: "win32",
      execPath: String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\bin\nimbus.exe`,
      appImage: undefined,
      home: String.raw`C:\Users\u`,
      localAppData: String.raw`C:\Users\u\AppData\Local`,
    };
    const h = harness({ shape: win, env: { SystemRoot: String.raw`C:\Windows` } });
    expect(await runScriptUpdate(h.deps)).toBe(0);
    expect(h.lines).toContain("Verified install.ps1 for v12.7.0 (Ed25519-signed SHA256SUMS).");
    expect(h.runs[0]?.command).toMatch(/powershell\.exe$/);
  });

  test("with no key given, the release key is used (a test key's signature does not verify)", async () => {
    const h = harness({ pid: 7 });
    const { publicKey: _omit, ...deps } = h.deps;
    expect(await runScriptUpdate(deps)).toBe(1);
    expect(h.lines.at(-1)).toContain("does not verify");
    expect(h.events).toEqual([]);
  });

  test("the default wait polls until the gateway exits", async () => {
    let checks = 0;
    const h = harness({ pid: 7, alive: () => ++checks < 3 });
    const { sleep: _s, stopWaitMs: _w, ...deps } = h.deps;
    expect(await runScriptUpdate(deps)).toBe(0);
    expect(checks).toBeGreaterThanOrEqual(3);
  });

  test("NIMBUS_UPDATER_DISABLE=1 refuses before any download", async () => {
    const h = harness({ env: { NIMBUS_UPDATER_DISABLE: "1" } });
    expect(await runScriptUpdate(h.deps)).toBe(1);
    expect(h.runs).toEqual([]);
  });
});

describe("runInherited", () => {
  test("returns the child's exit code", async () => {
    expect(
      await runInherited(process.execPath, ["-e", "process.exit(3)"], { ...process.env }),
    ).toBe(3);
  });

  test("a child killed by a signal is a failure", async () => {
    const code = await runInherited(
      process.execPath,
      ["-e", "process.kill(process.pid, 'SIGKILL')"],
      { ...process.env },
    );
    expect(code).toBe(process.platform === "win32" ? 1 : 128);
  });

  test("a program that cannot start rejects", async () => {
    await expect(runInherited("/nonexistent/nimbus-no-such-program", [], {})).rejects.toThrow();
  });
});

describe("scriptCommand", () => {
  const win: InstallShape = {
    ...linux,
    platform: "win32",
    localAppData: String.raw`C:\Users\u\AppData\Local`,
  };
  const cmd = (env: Record<string, string | undefined>) =>
    scriptCommand(win, String.raw`C:\t\install.ps1`, "12.7.0", String.raw`C:\t\SHA256SUMS`, env)
      .command;

  test("Windows falls back from an empty SystemRoot to windir, then to C:\\Windows", () => {
    expect(cmd({ SystemRoot: "", windir: String.raw`E:\W` })).toBe(
      String.raw`E:\W\System32\WindowsPowerShell\v1.0\powershell.exe`,
    );
    expect(cmd({})).toBe(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
  });

  test("Windows runs Windows PowerShell 5.1 with its own modules and names the parent", () => {
    const cmd = scriptCommand(
      { ...linux, platform: "win32", localAppData: String.raw`C:\Users\u\AppData\Local` },
      String.raw`C:\t\install.ps1`,
      "12.7.0",
      String.raw`C:\t\SHA256SUMS`,
      { SystemRoot: String.raw`C:\Windows`, PSModulePath: String.raw`C:\pwsh\Modules` },
    );
    expect(cmd.command).toBe(String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
    expect(cmd.args).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      String.raw`C:\t\install.ps1`,
      "-FromRelease",
      "12.7.0",
      "-Yes",
      "-ChecksumsFile",
      String.raw`C:\t\SHA256SUMS`,
    ]);
    expect(cmd.env["PSModulePath"]).toBe(
      String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\Modules`,
    );
    expect(cmd.env["NIMBUS_INSTALL_PARENT_PID"]).toBe(String(process.pid));
  });

  test("Windows finds SYSTEMROOT in any case and leaves no second PSModulePath to win", () => {
    const cmd = scriptCommand(
      { ...linux, platform: "win32", localAppData: String.raw`C:\Users\u\AppData\Local` },
      String.raw`C:\t\install.ps1`,
      "12.7.0",
      String.raw`C:\t\SHA256SUMS`,
      {
        SYSTEMROOT: String.raw`D:\Win`,
        PSMODULEPATH: String.raw`C:\pwsh\Modules`,
        nimbus_install_parent_pid: "1",
      },
    );
    expect(cmd.command).toBe(String.raw`D:\Win\System32\WindowsPowerShell\v1.0\powershell.exe`);
    const keys = Object.keys(cmd.env).map((k) => k.toLowerCase());
    expect(keys.filter((k) => k === "psmodulepath")).toHaveLength(1);
    expect(keys.filter((k) => k === "nimbus_install_parent_pid")).toHaveLength(1);
    expect(cmd.env["PSModulePath"]).toBe(
      String.raw`D:\Win\System32\WindowsPowerShell\v1.0\Modules`,
    );
  });
});
