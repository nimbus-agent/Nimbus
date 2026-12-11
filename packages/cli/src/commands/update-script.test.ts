import { describe, expect, it } from "bun:test";

import { NIMBUS_VERSION } from "../version.ts";
import { runUpdate } from "./update.ts";
import { runScriptUpdateCommand } from "./update-script.ts";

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
    stop: async () => {},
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
      },
      isAlive: (pid) => pid === 9,
      recordedPid: async () => undefined,
      identify: async () => ({ kind: "dead" }),
      update: async (deps) => {
        expect(deps.shape).toBe(shape);
        expect(deps.currentVersion).toBe(NIMBUS_VERSION);
        await deps.gateway.stop();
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
