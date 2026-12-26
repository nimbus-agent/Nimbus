/** The real effects behind the restart offer: what is sent, and when a gateway counts as stopped. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CLACK_CANCEL,
  clearFixture,
  FAKE_SOCKET_PATH,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import type { CliPlatformPaths } from "../paths.ts";
import type { InitEffects } from "./init.ts";

// Imported after cli-mocks, so the gateway-state reads go to its fake.
const { defaultInitDeps } = await import("./init.ts");
const { asRestartCheck } = await import("./init/real-deps.ts");

const PID = 4242;
const ANSWER = { rootLoaded: false, pendingApprovals: 1, runningTasks: 0, desktopApp: false };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-init-restart-"));
});
afterEach(() => {
  clearFixture();
  process.exitCode = 0;
  rmSync(dir, { recursive: true, force: true });
});

function paths(): CliPlatformPaths {
  return {
    runtimeDir: join(dir, "data"),
    baseConfigDir: join(dir, "config"),
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: join(dir, "config"),
    dataDir: join(dir, "data"),
    logDir: join(dir, "data", "logs"),
    socketPath: join(dir, "nimbus.sock"),
    extensionsDir: join(dir, "data", "extensions"),
    tempDir: join(dir, "tmp"),
    sandboxDir: join(dir, "sandbox"),
  };
}

function deps(over: Partial<InitEffects> = {}) {
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected effect");
  };
  return defaultInitDeps(paths(), {
    runStart: unexpected,
    runStop: unexpected,
    identify: unexpected,
    connectorDetectDeps: () => {
      throw new Error("unexpected effect");
    },
    confirm: unexpected,
    runWow: unexpected,
    select: unexpected,
    installPack: unexpected,
    ...over,
  });
}

function gateway(over: { connect?: () => Promise<void>; call?: () => Promise<unknown> }) {
  const calls: unknown[] = [];
  setFixture({
    gatewayState: { pid: PID, socketPath: FAKE_SOCKET_PATH },
    ipcClient: {
      connect: over.connect ?? (async () => {}),
      disconnect: async () => {},
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return over.call === undefined ? ANSWER : await over.call();
      },
    },
  });
  return calls;
}

describe("restartCheck", () => {
  test("sends the folder and returns the answer", async () => {
    const calls = gateway({});
    expect(await deps().restartCheck(dir)).toEqual(ANSWER);
    expect(calls).toEqual([{ method: "gateway.restartCheck", params: { root: dir } }]);
  });

  test("a gateway that does not know the method cannot say; any other failure from a live one is silence", async () => {
    gateway({
      call: async () => {
        throw Object.assign(new Error("Method not found"), { code: -32601 });
      },
    });
    expect(await deps().restartCheck(dir)).toBeNull();
    for (const e of [
      new Error("socket closed"),
      Object.assign(new Error("ERR_OWNER_ONLY"), { code: -32603 }),
    ]) {
      gateway({
        call: async () => {
          throw e;
        },
      });
      expect(await deps({ identify: async () => "gateway" }).restartCheck(dir)).toBe("silent");
    }
    gateway({
      connect: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    for (const [kind, expected] of [
      ["gateway", "silent"],
      ["unknown", "silent"],
      ["dead", "unreachable"],
      ["foreign", "unreachable"],
    ] as const) {
      expect(await deps({ identify: async () => kind }).restartCheck(dir)).toBe(expected);
    }
    clearFixture();
    expect(await deps().restartCheck(dir)).toBe("unreachable");
  });

  test("a malformed answer is no answer", () => {
    for (const bad of [null, "yes", {}, { ...ANSWER, runningTasks: "0" }]) {
      expect(asRestartCheck(bad)).toBeNull();
    }
  });
});

describe("confirmRestart", () => {
  test("passes the preselected answer on, and a cancel is no", async () => {
    const asked: unknown[] = [];
    const answers: unknown[] = [true, false, CLACK_CANCEL];
    const d = deps({
      confirm: async (o) => {
        asked.push(o);
        return answers.shift();
      },
    });
    expect(await d.confirmRestart(true)).toBe(true);
    expect(await d.confirmRestart(false)).toBe(false);
    expect(await d.confirmRestart(false)).toBe(false);
    expect(asked[0]).toEqual({ message: "Restart the gateway now?", initialValue: true });
    expect(asked[1]).toEqual({ message: "Restart the gateway now?", initialValue: false });
  });
});

describe("stopGateway", () => {
  test("true once the state file is gone, and runStop's exit code is not init's", async () => {
    gateway({});
    const seen: number[] = [];
    const d = deps({
      identify: async (pid) => {
        seen.push(pid);
        return "gateway";
      },
      runStop: async () => {
        clearFixture();
      },
    });
    expect(await d.stopGateway()).toBe(true);
    expect(seen).toEqual([PID]);
  });

  test("a gateway still there after the stop was not stopped", async () => {
    gateway({});
    const d = deps({
      identify: async () => "gateway",
      runStop: async () => {
        process.exitCode = 1;
      },
    });
    expect(await d.stopGateway()).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  test("a pid that is not recognised as a gateway is left alone, with its state file", async () => {
    gateway({});
    expect(await deps({ identify: async () => "foreign" }).stopGateway()).toBe(false);
  });
});

test("a plain install has nothing that keeps it from restarting", () => {
  expect(deps().restartRefusal()).toBeNull();
  expect(deps().restartNeedsPassphrase()).toBe(false);
});
