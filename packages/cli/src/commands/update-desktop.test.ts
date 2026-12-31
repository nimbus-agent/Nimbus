import { afterAll, beforeEach, describe, expect, it } from "bun:test";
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
