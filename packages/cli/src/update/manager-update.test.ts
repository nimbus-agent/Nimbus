import { describe, expect, test } from "bun:test";
import type { ManagedInstall } from "./managed-install.ts";
import { type ManagerUpdateDeps, runManagerCheck, runManagerUpdate } from "./manager-update.ts";
import type { GatewayControl } from "./script-update.ts";

const BREW: ManagedInstall = { manager: "homebrew", program: "/b/bin/brew", cli: "/b/bin/nimbus" };
const SCOOP: ManagedInstall = { manager: "scoop", program: "s.ps1", cli: "c.exe" };

const release = (tag: string | undefined): ManagerUpdateDeps["source"] => ({
  base: "https://example.test/nimbus",
  fetch: async () =>
    tag === undefined
      ? new Response("", { status: 500 })
      : new Response(null, {
          status: 302,
          headers: { location: `https://example.test/nimbus/releases/tag/${tag}` },
        }),
});

/** Records what happens, in order. `codes` answers a command by its last argument. */
function harness(over: Partial<ManagerUpdateDeps> & { codes?: Record<string, number> } = {}) {
  const { codes = {}, ...rest } = over;
  const did: string[] = [];
  const lines: string[] = [];
  let alive = true;
  const deps: ManagerUpdateDeps = {
    install: BREW,
    currentVersion: "12.30.0",
    source: release("v12.31.0"),
    gateway: {
      runningPid: async () => 7,
      stop: async () => {
        did.push("stop");
        alive = false;
        return true;
      },
      isAlive: () => alive,
    },
    run: async (command, args) => {
      const name = command.includes("powershell") ? "handover" : `${command} ${args.join(" ")}`;
      did.push(name);
      return codes[args.at(-1) ?? ""] ?? codes[name] ?? 0;
    },
    versionOf: async () => "12.31.0",
    handoverRefusal: () => null,
    confirm: async (question) => {
      did.push(question);
      return true;
    },
    log: (l) => lines.push(l),
    env: {},
    pid: 42,
    sleep: async () => {},
    ...rest,
  };
  return { deps, did, lines };
}

const BREW_STEPS = [
  "Run `brew upgrade nimbus` now? [y/N] ",
  "/b/bin/brew update",
  "stop",
  "/b/bin/brew upgrade nimbus",
  "/b/bin/nimbus start --no-wizard",
];

describe("the versions", () => {
  test.each([
    ["v12.31.0", 1],
    ["v12.30.0", 0],
    [undefined, 2],
  ])("--check with %s as the newest exits %i and runs nothing", async (tag, code) => {
    const h = harness({ source: release(tag) });
    expect(await runManagerCheck(h.deps)).toBe(code);
    expect(h.did).toEqual([]);
  });

  test("up to date, or unreadable: nothing is asked or run", async () => {
    const same = harness({ source: release("v12.30.0") });
    expect(await runManagerUpdate(same.deps)).toBe(0);
    const none = harness({ source: release(undefined) });
    expect(await runManagerUpdate(none.deps)).toBe(1);
    expect([...same.did, ...none.did]).toEqual([]);
  });

  test("a No changes nothing and names the command", async () => {
    const h = harness({ confirm: async () => false });
    expect(await runManagerUpdate(h.deps)).toBe(0);
    expect(h.did).toEqual([]);
    expect(h.lines.at(-1)).toContain("brew upgrade nimbus");
  });
});

describe("Homebrew", () => {
  test("refreshes, stops the gateway, upgrades and starts the gateway from brew's link", async () => {
    const h = harness();
    expect(await runManagerUpdate(h.deps)).toBe(0);
    expect(h.did).toEqual(BREW_STEPS);
    expect(h.lines.at(-1)).toBe("Updated to 12.31.0.");
  });

  test("a gateway that did not run is not started", async () => {
    const gateway = { ...harness().deps.gateway, runningPid: async () => undefined };
    const h = harness({ gateway });
    expect(await runManagerUpdate(h.deps)).toBe(0);
    expect(h.did).toEqual([BREW_STEPS[0], BREW_STEPS[1], BREW_STEPS[3]] as string[]);
  });

  test("a failed upgrade gives brew's code, and the gateway runs again", async () => {
    const h = harness({ codes: { nimbus: 3 } });
    expect(await runManagerUpdate(h.deps)).toBe(3);
    expect(h.did).toEqual(BREW_STEPS);
  });

  test("a brew that cannot be run still leaves the gateway running", async () => {
    const h = harness();
    const run: ManagerUpdateDeps["run"] = async (command, args, env) => {
      if (args[0] === "upgrade") throw new Error("EACCES");
      return h.deps.run(command, args, env);
    };
    await expect(runManagerUpdate({ ...h.deps, run })).rejects.toThrow("EACCES");
    expect(h.did.at(-1)).toBe("/b/bin/nimbus start --no-wizard");
  });

  test("an unchanged version is never called an update", async () => {
    const h = harness({ versionOf: async () => "12.30.0" });
    expect(await runManagerUpdate(h.deps)).toBe(1);
    expect(h.lines.at(-1)).toContain("does not have the new version yet");
  });

  test("a package list that cannot be refreshed does not stop the update", async () => {
    const h = harness({ codes: { update: 1 } });
    expect(await runManagerUpdate(h.deps)).toBe(0);
    expect(h.did).toEqual(BREW_STEPS);
    expect(h.lines.join("\n")).toContain("could not refresh");
  });

  test("a new copy that does not run is never called an update", async () => {
    const h = harness({ versionOf: async () => undefined });
    expect(await runManagerUpdate(h.deps)).toBe(1);
    expect(h.lines.at(-1)).toContain("does not run");
  });

  test("a gateway that does not start again gives its code", async () => {
    const h = harness({ codes: { "--no-wizard": 4 } });
    expect(await runManagerUpdate(h.deps)).toBe(4);
    expect(h.lines.join("\n")).toContain("Run `nimbus start`");
  });

  test.each<[string, Partial<GatewayControl>]>([
    ["refuses to stop", { stop: async () => false }],
    ["does not end", { stop: async () => true, isAlive: () => true }],
    ["could not be started again", { restartRefusal: async () => "No passphrase." }],
  ])("a gateway that %s ends it before brew upgrades", async (_, part) => {
    const h = harness({
      gateway: { ...harness().deps.gateway, ...part },
      stopWaitMs: 0,
    });
    expect(await runManagerUpdate(h.deps)).toBe(1);
    expect(h.did).not.toContain("/b/bin/brew upgrade nimbus");
  });
});

describe("Scoop", () => {
  test("stops the gateway, hands over, and promises no more than that", async () => {
    const h = harness({ install: SCOOP });
    expect(await runManagerUpdate(h.deps)).toBe(0);
    expect(h.did).toEqual(["Run `scoop update nimbus` now? [y/N] ", "stop", "handover"]);
    expect(h.lines.join("\n")).not.toContain("Updated to");
  });

  test("a hand-over that cannot work is said before anything is asked or stopped", async () => {
    const h = harness({ install: SCOOP, handoverRefusal: () => "not here" });
    expect(await runManagerUpdate(h.deps)).toBe(1);
    expect(h.did).toEqual([]);
    expect(h.lines.at(-1)).toBe("not here");
  });

  test("a hand-over that does not start: the gateway runs again", async () => {
    const h = harness({ install: SCOOP, codes: { handover: 1 } });
    expect(await runManagerUpdate(h.deps)).toBe(1);
    expect(h.did.at(-1)).toBe("c.exe start --no-wizard");
  });
});
