import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { DesktopUpdateDeps } from "../update/desktop-update.ts";
import { runDesktopUpdateCommand, terminalOutput } from "./update-desktop.ts";

const out = captureOutput();
afterAll(() => {
  out.restore();
});
beforeEach(() => {
  out.reset();
});

const base = { runtimeDir: "unused", baseConfigDir: "unused", socketPath: "unused" };
const source = (version: string): DesktopUpdateDeps["source"] => ({
  base: "https://example.test",
  fetch: async () => new Response(JSON.stringify({ version })),
});
const never = async (): Promise<string> => {
  throw new Error("asked");
};

describe("runDesktopUpdateCommand", () => {
  it("refuses in demo mode before it reads anything", async () => {
    const reached: DesktopUpdateDeps["source"] = {
      base: "https://example.test",
      fetch: () => Promise.reject(new Error("fetched")),
    };
    const code = await runDesktopUpdateCommand(
      { mode: "apply", yes: true },
      never,
      { source: reached },
      () => ({ ...base, demo: true }),
    );
    expect(code).toBe(1);
    expect(out.stderr).toContain("not available in demo mode");
  });

  it("--check answers with the exit code and asks nothing", async () => {
    const check = (version: string) =>
      runDesktopUpdateCommand(
        { mode: "check", yes: false },
        never,
        { source: source(version), currentVersion: "12.30.0" },
        () => base,
      );
    expect(await check("12.31.0")).toBe(1);
    expect(await check("12.30.0")).toBe(0);
  });

  it("anything but yes at the question ends the command", async () => {
    const lines: string[] = [];
    let asked = 0;
    const code = await runDesktopUpdateCommand(
      { mode: "apply", yes: false },
      async () => {
        asked += 1;
        return "\n";
      },
      {
        log: (line) => lines.push(line),
        source: source("12.31.0"),
        currentVersion: "12.30.0",
        plan: () => ({ command: "app", args: [], env: {} }),
        start: () => {
          throw new Error("started");
        },
      },
      () => base,
    );
    expect(code).toBe(0);
    expect(asked).toBe(1);
    expect(lines.at(-1)).toBe("Aborted.");
  });
});

describe("the wiring around a real child process", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-update-desktop-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (command: string, args: readonly string[], lines: string[]) =>
    runDesktopUpdateCommand(
      { mode: "apply", yes: true },
      never,
      {
        source: source("12.31.0"),
        currentVersion: "12.30.0",
        log: (line) => lines.push(line),
        plan: () => ({ command, args, env: process.env }),
      },
      () => ({ ...base, runtimeDir: dir }),
    );

  it("an app that is not there ends it at once and leaves no request", async () => {
    const lines: string[] = [];
    expect(await run(join(dir, "no-app"), [], lines)).toBe(1);
    expect(lines.at(-1)).toContain("could not be started");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("Ctrl+C while the app starts takes the request back and is listened to no longer", async () => {
    const lines: string[] = [];
    const before = process.listenerCount("SIGINT");
    const code = run(process.execPath, ["-e", "setTimeout(() => {}, 2000)"], lines);
    const until = Date.now() + 5_000;
    while (process.listenerCount("SIGINT") === before && Date.now() < until) await Bun.sleep(5);
    process.emit("SIGINT");
    expect(await code).toBe(130);
    expect(lines.at(-1)).toBe("Cancelled.");
    expect(readdirSync(dir)).toEqual([]);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("terminalOutput", () => {
  const written = (isTty: boolean): string => {
    let text = "";
    const t = terminalOutput({ write: (s) => (text += s) }, isTty);
    t.status("1%");
    t.status("2%");
    t.log("done");
    return text;
  };

  it("redraws one line at a terminal and clears it for the next", () => {
    expect(written(true)).toBe("1%\r\u001b[2K2%\r\u001b[2Kdone\n");
  });

  it("writes only whole lines to a file or a pipe", () => {
    expect(written(false)).toBe("done\n");
  });
});
