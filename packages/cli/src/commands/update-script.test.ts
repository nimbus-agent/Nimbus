import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NIMBUS_VERSION } from "../version.ts";
import type { StopOutcome } from "./stop.ts";
import { runUpdate } from "./update.ts";
import { productionWiring, runScriptUpdateCommand } from "./update-script.ts";

describe("runUpdate on the install script's own directory (Phase 9 slice 7b)", () => {
  const scriptShape = {
    platform: "win32",
    execPath: String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\bin\nimbus.exe`,
    appImage: undefined,
    home: String.raw`C:\Users\u`,
    localAppData: String.raw`C:\Users\u\AppData\Local`,
  };

  it("leaves an MSI install to the MSI: its hint, exit 0, nothing downloaded", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (m?: unknown) => {
      logs.push(String(m));
    };
    try {
      await runUpdate([], { channel: null, shape: scriptShape, msiInstalled: () => true });
    } finally {
      console.log = origLog;
    }
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n").toLowerCase()).toContain("msi");
  });
});

describe("runScriptUpdateCommand wiring", () => {
  const shape = {
    platform: "linux",
    execPath: "/home/u/.local/bin/nimbus",
    appImage: undefined,
    home: "/home/u",
    localAppData: undefined,
  };
  const base = {
    stop: async () => true,
    isAlive: () => false,
    write: () => {},
  };

  it("hands runScriptUpdate a gateway that counts only a pid that is the gateway", async () => {
    const seen: (number | undefined)[] = [];
    for (const [pid, target] of [
      [undefined, { kind: "gateway" }],
      [41, { kind: "gateway" }],
      [42, { kind: "dead" }],
      [43, { kind: "foreign", image: "/usr/bin/vim" }],
    ] as const) {
      const code = await runScriptUpdateCommand(shape, true, async () => "", {
        ...base,
        recordedPid: async () => pid,
        identify: async () => target,
        update: async (deps) => {
          seen.push(await deps.gateway.runningPid());
          return 0;
        },
      });
      expect(code).toBe(0);
    }
    expect(seen).toEqual([undefined, 41, undefined, undefined]);
  });

  it("a pid whose image cannot be read stops the update with exit 1", async () => {
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m?: unknown) => {
      errors.push(String(m));
    };
    try {
      const code = await runScriptUpdateCommand(shape, true, async () => "", {
        ...base,
        recordedPid: async () => 44,
        identify: async () => ({ kind: "unknown", detail: "ps failed" }),
        update: async (deps) => {
          await deps.gateway.runningPid();
          return 0;
        },
      });
      expect(code).toBe(1);
    } finally {
      console.error = orig;
    }
    expect(errors.join("\n")).toContain("cannot tell whether pid 44 is the gateway (ps failed)");
  });

  it("asks before installing unless --yes, and only a yes installs", async () => {
    const answers: boolean[] = [];
    const prompts: string[] = [];
    for (const [yes, line] of [
      [true, "n"],
      [false, "y"],
      [false, " Yes "],
      [false, "no"],
      [false, ""],
    ] as const) {
      await runScriptUpdateCommand(shape, yes, async () => line, {
        ...base,
        recordedPid: async () => undefined,
        identify: async () => ({ kind: "dead" }),
        write: (t) => prompts.push(t),
        update: async (deps) => {
          answers.push(await deps.confirm());
          return 0;
        },
      });
    }
    expect(answers).toEqual([true, true, true, false, false]);
    expect(prompts).toEqual(Array(4).fill("Install it now? [y/N] "));
  });

  it("passes the shape and this CLI's version, and stop and isAlive through", async () => {
    let stopped = 0;
    await runScriptUpdateCommand(shape, true, async () => "", {
      ...base,
      stop: async () => {
        stopped++;
        return false;
      },
      isAlive: (pid) => pid === 9,
      recordedPid: async () => undefined,
      identify: async () => ({ kind: "dead" }),
      update: async (deps) => {
        expect(deps.shape).toBe(shape);
        expect(deps.currentVersion).toBe(NIMBUS_VERSION);
        expect(await deps.gateway.stop()).toBe(false);
        expect(deps.gateway.isAlive(9)).toBe(true);
        expect(deps.gateway.isAlive(8)).toBe(false);
        return 5;
      },
    });
    expect(stopped).toBe(1);
  });

  it("reports a thrown non-Error and exits 1", async () => {
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m?: unknown) => {
      errors.push(String(m));
    };
    try {
      const code = await runScriptUpdateCommand(shape, true, async () => "", {
        ...base,
        recordedPid: async () => undefined,
        identify: async () => ({ kind: "dead" }),
        update: async () => {
          throw "offline";
        },
      });
      expect(code).toBe(1);
    } finally {
      console.error = orig;
    }
    expect(errors).toEqual(["nimbus update: offline"]);
  });
});

describe("the production wiring, pointed at a temp dir", () => {
  function paths(dataDir: string) {
    return {
      runtimeDir: dataDir,
      baseConfigDir: dataDir,
      profile: { name: "default", separate: false, source: "default" as const },
      configDir: dataDir,
      dataDir,
      logDir: dataDir,
      socketPath: join(dataDir, "s.sock"),
      extensionsDir: dataDir,
      tempDir: dataDir,
      sandboxDir: dataDir,
    };
  }

  it("reads the recorded pid, stops through the CLI's stop (never by force), and writes the prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-update-wiring-"));
    try {
      const forced: boolean[] = [];
      const outcomes: StopOutcome[] = ["stopped", "still-running", "refused"];
      const written: string[] = [];
      // A reader of its own: cli-mocks.ts replaces gateway-process.ts with mock.module, which
      // leaks into this file when the Linux coverage run shares one process (--no-isolate).
      const w = productionWiring({
        paths: () => paths(dir),
        profilePaths: () => paths(dir),
        readState: async (p) => {
          const f = join(p.runtimeDir, "gateway.json");
          return existsSync(f)
            ? (JSON.parse(readFileSync(f, "utf8")) as { pid: number })
            : undefined;
        },
        stopGateway: async (force) => {
          forced.push(force);
          return outcomes.shift() ?? "stopped";
        },
        out: { write: (t: string) => written.push(t) },
      });
      expect(await w.recordedPid()).toBeUndefined();
      writeFileSync(join(dir, "gateway.json"), JSON.stringify({ pid: 4321, socketPath: "x" }));
      expect(await w.recordedPid()).toBe(4321);
      expect([await w.stop(), await w.stop(), await w.stop()]).toEqual([true, true, false]);
      expect(forced).toEqual([false, false, false]);
      w.write("Install it now? [y/N] ");
      expect(written).toEqual(["Install it now? [y/N] "]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands runScriptUpdate a fetch that reaches the network and a log that prints", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m?: unknown) => {
      logs.push(String(m));
    };
    try {
      let body = "";
      const code = await runScriptUpdateCommand(
        {
          platform: "linux",
          execPath: "/home/u/.local/bin/nimbus",
          appImage: undefined,
          home: "/home/u",
          localAppData: undefined,
        },
        true,
        async () => "",
        {
          recordedPid: async () => undefined,
          identify: async () => ({ kind: "dead" }),
          update: async (deps) => {
            deps.log("checking");
            body = await (await deps.source.fetch(`http://127.0.0.1:${server.port}/x`)).text();
            return 0;
          },
        },
      );
      expect(code).toBe(0);
      expect(body).toBe("ok");
      expect(logs).toEqual(["checking"]);
    } finally {
      console.log = orig;
      server.stop(true);
    }
  });
});
