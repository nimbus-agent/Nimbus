import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CLACK_CANCEL,
  clearFixture,
  FAKE_SOCKET_PATH,
  type RecordedClientConstruction,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { CliPlatformPaths } from "../paths.ts";
import type { InitEffects } from "./init.ts";

// Imported AFTER cli-mocks, so the gateway-state read and the IPC client are the in-process fakes.
const { defaultInitDeps } = await import("./init.ts");
const { INTERACTIVE_RPC_TIMEOUT_MS } = await import("../lib/rpc-timeouts.ts");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-init-role-fx-"));
});

afterEach(() => {
  clearFixture();
  rmSync(dir, { recursive: true, force: true });
});

function paths(): CliPlatformPaths {
  return {
    runtimeDir: join(dir, "data"),
    baseConfigDir: join(dir, "config"),
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: join(dir, "config"),
    dataDir: join(dir, "data"),
    logDir: join(dir, "logs"),
    socketPath: join(dir, "nimbus.sock"),
    extensionsDir: join(dir, "extensions"),
    tempDir: join(dir, "tmp"),
    sandboxDir: join(dir, "sandbox"),
  };
}

function roleDeps(over: Partial<InitEffects>): ReturnType<typeof defaultInitDeps>["role"] {
  return defaultInitDeps(paths(), over as InitEffects).role;
}

function gateway(): {
  calls: Array<{ method: string; params: unknown }>;
  constructions: RecordedClientConstruction[];
} {
  const calls: Array<{ method: string; params: unknown }> = [];
  const constructions: RecordedClientConstruction[] = [];
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    clientConstructions: constructions,
    ipcClient: {
      connect: async (): Promise<void> => {},
      disconnect: async (): Promise<void> => {},
      call: async (method: string, params: unknown): Promise<unknown> => {
        calls.push({ method, params });
        return { ok: true };
      },
    },
  });
  return { calls, constructions };
}

describe("the role step's gateway calls", () => {
  test("`call` forwards the method and params and returns the reply", async () => {
    const { calls } = gateway();
    expect(await roleDeps({}).call("pack.list", { a: 1 })).toEqual({ ok: true });
    expect(calls).toEqual([{ method: "pack.list", params: { a: 1 } }]);
  });

  test("`connectorAuth` waits for a browser sign-in on the interactive budget", async () => {
    const { calls, constructions } = gateway();
    await roleDeps({}).connectorAuth("linear");
    expect(calls).toEqual([{ method: "connector.auth", params: { service: "linear" } }]);
    expect(constructions.at(-1)?.opts).toEqual({ requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS });
  });

  test("`installPack` is handed the same paths init itself uses", async () => {
    const seen: unknown[] = [];
    const role = roleDeps({
      installPack: async (id, p) => {
        seen.push([id, p]);
        return 2;
      },
    });
    expect(await role.installPack("pm")).toBe(2);
    expect(seen).toEqual([["pm", paths()]]);
  });
});

describe("the role step's prompts", () => {
  const CHOICES = [{ value: "design", label: "Design", hint: "Figma" }];

  test.each([
    ["a choice", "design", "design"],
    ["a cancel", CLACK_CANCEL, undefined],
    ["a non-string", 4, undefined],
  ])("selectRole on %s resolves %p", async (_label, answer, expected) => {
    const asked: unknown[] = [];
    const role = roleDeps({
      select: async (opts) => {
        asked.push(opts);
        return answer;
      },
    });
    expect(await role.selectRole(CHOICES)).toBe(expected);
    expect(asked).toEqual([{ message: "What do you do?", options: CHOICES }]);
  });

  test.each([
    ["a yes", true, true],
    ["a no", false, false],
    ["a cancel", CLACK_CANCEL, false],
  ])("confirmConnect on %s resolves %p", async (_label, answer, expected) => {
    const asked: unknown[] = [];
    const role = roleDeps({
      confirm: async (opts) => {
        asked.push(opts);
        return answer;
      },
    });
    expect(await role.confirmConnect("Linear")).toBe(expected);
    expect(asked).toEqual([
      {
        message: "Connect Linear now? (opens your browser; needs your own OAuth client ID)",
        initialValue: false,
      },
    ]);
  });
});

test("init and its role step write progress to stdout and failures to stderr", () => {
  const deps = defaultInitDeps(paths(), {} as InitEffects);
  const out = captureOutput();
  try {
    deps.log("a");
    deps.error("b");
    deps.role.log("c");
    deps.role.error("d");
  } finally {
    out.restore();
  }
  expect(out.stdout).toBe("a\nc\n");
  expect(out.stderr).toBe("b\nd\n");
});
