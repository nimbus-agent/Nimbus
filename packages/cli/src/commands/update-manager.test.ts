import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { realpathSync } from "node:fs";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { ManagedInstall, managedInstall } from "../update/managed-install.ts";
import { runUpdate } from "./update.ts";
import {
  currentManagedInstall,
  runManagerUpdateCommand,
  scoopHandoverRefusal,
  versionOf,
} from "./update-manager.ts";

const out = captureOutput();
afterAll(() => {
  out.restore();
  process.exitCode = 0;
});
beforeEach(() => {
  out.reset();
  process.exitCode = 0;
});

const BREW: ManagedInstall = { manager: "homebrew", program: "/b/bin/brew", cli: "/b/bin/nimbus" };

describe("runUpdate for a package manager's copy", () => {
  it("hands a Homebrew copy over with its arguments and takes the exit code", async () => {
    const handed: unknown[] = [];
    await runUpdate(["--yes"], {
      channel: "homebrew",
      managed: () => BREW,
      managerUpdate: async (install, args) => {
        handed.push(install, args);
        return 3;
      },
    });
    expect(handed).toEqual([BREW, { mode: "apply", yes: true }]);
    expect(process.exitCode).toBe(3);
  });

  it.each([
    ["scoop", undefined],
    ["scoop", BREW],
    ["winget", BREW],
  ] as const)("%s without a matching install only prints the command", async (channel, install) => {
    await runUpdate(["--yes"], {
      channel,
      managed: () => install,
      managerUpdate: () => Promise.reject(new Error("reached")),
    });
    expect(out.stdout).toContain("to update.");
    expect(process.exitCode).toBe(0);
  });
});

describe("currentManagedInstall", () => {
  it("looks where this process really runs from, unless self-update is switched off", () => {
    const seen: string[] = [];
    const find: typeof managedInstall = (platform, execPath) => {
      seen.push(platform, execPath);
      return BREW;
    };
    expect(currentManagedInstall({ NIMBUS_UPDATER_DISABLE: "1" }, find)).toBeUndefined();
    expect(seen).toEqual([]);
    expect(currentManagedInstall({}, find)).toEqual(BREW);
    expect(seen).toEqual([process.platform, realpathSync(process.execPath)]);
  });
});

describe("runManagerUpdateCommand", () => {
  const newest = (tag: string) => ({
    base: "https://example.test/nimbus",
    fetch: async () =>
      new Response(null, {
        status: 302,
        headers: { location: `https://example.test/nimbus/releases/tag/${tag}` },
      }),
  });
  const paths = { runtimeDir: "unused", baseConfigDir: "unused", socketPath: "unused" };

  it("refuses in demo mode before it reads anything", async () => {
    const code = await runManagerUpdateCommand(
      BREW,
      { mode: "apply", yes: true },
      async () => "",
      { source: { base: "https://example.test", fetch: () => Promise.reject(new Error("read")) } },
      () => ({ ...paths, demo: true }),
    );
    expect(code).toBe(1);
    expect(out.stderr).toContain("not available in demo mode");
  });

  it("--check answers with the exit code and runs nothing", async () => {
    const check = (tag: string) =>
      runManagerUpdateCommand(
        BREW,
        { mode: "check", yes: false },
        () => Promise.reject(new Error("asked")),
        { currentVersion: "1.0.0", source: newest(tag) },
        () => paths,
      );
    expect(await check("v2.0.0")).toBe(1);
    expect(await check("v1.0.0")).toBe(0);
  });

  it("only a yes at the question runs the package manager", async () => {
    const ran: string[] = [];
    const answer = (line: string) =>
      runManagerUpdateCommand(
        BREW,
        { mode: "apply", yes: false },
        async () => line,
        {
          currentVersion: "1.0.0",
          source: newest("v2.0.0"),
          gateway: {
            runningPid: async () => undefined,
            stop: async () => true,
            isAlive: () => false,
          },
          run: async (_, args) => {
            ran.push(args.join(" "));
            return 0;
          },
          versionOf: async () => "2.0.0",
        },
        () => paths,
      );
    expect(await answer("\n")).toBe(0);
    expect(ran).toEqual([]);
    expect(await answer("yes\r\n")).toBe(0);
    expect(ran).toEqual(["update", "upgrade nimbus"]);
  });

  it("an error becomes a message and exit code 1", async () => {
    const code = await runManagerUpdateCommand(BREW, { mode: "apply", yes: true }, async () => "", {
      currentVersion: "1.0.0",
      source: {
        base: "https://example.test/nimbus",
        fetch: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://example.test/nimbus/releases/tag/v2.0.0" },
          }),
      },
      gateway: {
        runningPid: () => Promise.reject(new Error("cannot tell")),
        stop: async () => true,
        isAlive: () => false,
      },
      run: async () => 0,
    });
    expect(code).toBe(1);
    expect(out.stderr).toContain("nimbus update: cannot tell");
  });
});

it("Scoop is refused without a terminal or with a passphrase, with the commands to type", () => {
  expect(scoopHandoverRefusal(true, false)).toBeNull();
  for (const refusal of [scoopHandoverRefusal(false, false), scoopHandoverRefusal(true, true)]) {
    expect(refusal).toContain("nimbus stop, scoop update, scoop update nimbus, nimbus start");
  }
});

it("versionOf reads the version a program prints, and nothing from one that fails", async () => {
  expect(await versionOf(process.execPath)).toBe(Bun.version);
  expect(await versionOf("no-such-program-here")).toBeUndefined();
});
