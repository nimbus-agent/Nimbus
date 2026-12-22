import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import type { SpawnFn } from "./config.ts";
import {
  makeTmp,
  relocateConfigEnv,
  runConfig,
  runConfigEdit,
  runConfigList,
  runConfigSet,
} from "./testing/config.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runConfig (dispatcher)", () => {
  let tmp: string;
  // The dispatcher resolves the platform paths itself; `relocateConfigEnv` keeps them all under a
  // temp root, so neither the routes that read nor the ones that write can reach the real profile.
  let env: ReturnType<typeof relocateConfigEnv>;
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
    tmp = makeTmp();
    env = relocateConfigEnv();
  });
  afterEach(() => {
    env.restore();
    clearFixture();
    process.exitCode = 0;
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });

  it("prints help on no args", async () => {
    await runConfig([]);
    expect(out.stdout).toContain("nimbus config");
    expect(out.stdout).toContain("Usage:");
  });

  it("prints help on 'help' / '--help' / '-h'", async () => {
    await runConfig(["help"]);
    expect(out.stdout).toContain("nimbus config");
    out.reset();
    await runConfig(["--help"]);
    expect(out.stdout).toContain("nimbus config");
    out.reset();
    await runConfig(["-h"]);
    expect(out.stdout).toContain("nimbus config");
  });

  it("rejects unknown subcommands", async () => {
    await expect(runConfig(["bogus"])).rejects.toThrow("Unknown config subcommand: bogus");
  });

  it("throws on 'validate' when gateway is not running", async () => {
    setFixture({});
    await expect(runConfig(["validate"])).rejects.toThrow(
      "Gateway is not running. Start with: nimbus start",
    );
  });

  it("routes 'validate' through withGatewayIpc", async () => {
    const ipc = createMockIpcClient([{ ok: true, errors: [], warnings: [] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConfig(["validate"]);
    expect(ipc.calls[0]).toEqual({ method: "config.validate", params: {} });
  });

  it("routes 'list' to runConfigList", async () => {
    // runConfig builds tomlPath from getCliPlatformPaths() — here the relocated config dir, which
    // holds no nimbus.toml yet.
    await runConfig(["list"]);
    expect(out.stdout.split("\n")[0]).toBe(join(env.configDir, "nimbus.toml"));
    // The list command always prints the env-override legend regardless of file presence
    expect(out.stdout).toContain("NIMBUS_PROFILE");
    expect(out.stdout).toContain("(file missing)");
  });

  it("routes 'get' with a key to runConfigGet (not set)", async () => {
    // The relocated config dir has no nimbus.toml and `relocateConfigEnv` cleared the env override
    // for this key, so the only correct answer is the placeholder.
    await runConfig(["get", "telemetry.endpoint"]);
    expect(out.stdout).toBe("(not set)\n");
  });

  it("routes 'get' with no key to runConfigGet usage error", async () => {
    await expect(runConfig(["get"])).rejects.toThrow("Usage: nimbus config get");
  });

  it("routes 'set' with incomplete args to runConfigSet usage error", async () => {
    await expect(runConfig(["set"])).rejects.toThrow("Usage: nimbus config set");
  });

  it("routes 'set' with valid args to runConfigSet", async () => {
    // Override the paths by calling runConfigSet directly with a tmp path
    // since runConfig derives tomlPath from platform paths
    // We test routing at the dispatcher level by verifying the set subcommand
    // does not throw for valid args (even if it writes to the platform config dir)
    // Use a direct call to runConfigSet to test the write path
    const tomlPath = join(tmp, "nimbus.toml");
    runConfigSet(tomlPath, "telemetry.enabled", "false");
    expect(out.stdout).toContain("Updated telemetry.enabled");
    expect(out.stdout).toContain("Restart the Gateway");
  });

  it("routes 'edit' to runConfigEdit using a stub", async () => {
    // We can't use runConfig directly for edit since it calls real spawn
    // Instead test that the edit branch calls runConfigEdit; verify via
    // the spawnFn DI by calling runConfigEdit with a stub
    const calls: string[] = [];
    const spawnStub = (
      cmd: string,
      _args: string[],
      _opts: { stdio: "inherit"; shell: boolean },
    ): EventEmitter => {
      calls.push(cmd);
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit("close", 0);
      });
      return emitter;
    };
    await runConfigEdit(join(tmp, "nimbus.toml"), spawnStub);
    expect(calls).toHaveLength(1);
  });
});

describe("nimbus config list --json", () => {
  let tmp: string;
  beforeEach(() => {
    out.reset();
    tmp = makeTmp();
  });
  afterEach(() => {
    clearFixture();
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });

  type ConfigListDoc = {
    path: string;
    exists: boolean;
    keys: Array<{ key: string; value: string; source: string; envVar: string | null }>;
    raw: string | null;
  };

  /** Parses the whole of stdout — proves the legend/prose never reached stdout. */
  function parseStdout(): ConfigListDoc {
    return JSON.parse(out.stdout) as ConfigListDoc;
  }

  it("emits path/exists/keys/raw with the file body verbatim", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    const body = "[telemetry]\nenabled = false\n";
    writeFileSync(tomlPath, body, "utf8");
    const savedEnv = process.env["NIMBUS_TELEMETRY_ENABLED"];
    delete process.env["NIMBUS_TELEMETRY_ENABLED"];
    try {
      runConfigList(tomlPath, { json: true });
    } finally {
      if (savedEnv !== undefined) {
        process.env["NIMBUS_TELEMETRY_ENABLED"] = savedEnv;
      }
    }

    const doc = parseStdout();
    expect(doc.path).toBe(tomlPath);
    expect(doc.exists).toBe(true);
    expect(doc.raw).toBe(body);
    const telemetry = doc.keys.find((k) => k.key === "telemetry.enabled");
    expect(telemetry?.source).toBe("file");
    expect(telemetry?.value).toBe("false");
    expect(telemetry?.envVar).toBeNull();
    // The prose env-override legend is human-only.
    expect(out.stdout).not.toContain("NIMBUS_PROFILE");
  });

  it("marks env-sourced keys with source 'env' and the variable name", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    const savedEnv = process.env["NIMBUS_TELEMETRY_ENABLED"];
    process.env["NIMBUS_TELEMETRY_ENABLED"] = "true";
    try {
      runConfigList(tomlPath, { json: true });
    } finally {
      if (savedEnv === undefined) {
        delete process.env["NIMBUS_TELEMETRY_ENABLED"];
      } else {
        process.env["NIMBUS_TELEMETRY_ENABLED"] = savedEnv;
      }
    }

    const telemetry = parseStdout().keys.find((k) => k.key === "telemetry.enabled");
    expect(telemetry?.source).toBe("env");
    expect(telemetry?.envVar).toBe("NIMBUS_TELEMETRY_ENABLED");
    expect(telemetry?.value).toBe("true");
  });

  it("reports exists:false and raw:null when the file is missing", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    runConfigList(tomlPath, { json: true });

    const doc = parseStdout();
    expect(doc.exists).toBe(false);
    expect(doc.raw).toBeNull();
    expect(out.stdout).not.toContain("(file missing)");
  });

  it("is routed from the dispatcher when --json follows the subcommand", async () => {
    // The dispatcher resolves its own config dir, so relocate it: the document must then describe
    // THAT path (absent), never the developer's real nimbus.toml.
    const env = relocateConfigEnv();
    try {
      await runConfig(["list", "--json"]);
      const doc = parseStdout();
      expect(doc.path).toBe(join(env.configDir, "nimbus.toml"));
      expect(doc.exists).toBe(false);
      expect(doc.raw).toBeNull();
      expect(out.stdout).not.toContain("NIMBUS_PROFILE");
    } finally {
      env.restore();
    }
  });
});

// The dispatcher derives `tomlPath` from the platform paths. `NIMBUS_CONFIG_DIR` relocates the
// config directory on every OS (`paths.ts`'s `configDirOverride`), and `relocateConfigEnv` points
// the rest under the same temp root, so these cases let `runConfig` write for real while the real
// nimbus.toml — and the real data directory, on Windows and Linux — stays out of reach.
describe("runConfig (dispatcher) against a relocated config dir", () => {
  let env: ReturnType<typeof relocateConfigEnv>;
  let configDir: string;

  beforeEach(() => {
    out.reset();
    env = relocateConfigEnv();
    configDir = env.configDir;
  });
  afterEach(() => {
    env.restore();
  });

  it("'set' writes nimbus.toml in the resolved config dir, and 'get' reads it back", async () => {
    const tomlPath = join(configDir, "nimbus.toml");
    await runConfig(["set", "llm.prefer_local", "true"]);
    expect(readFileSync(tomlPath, "utf8")).toBe("[llm]\nprefer_local = true\n");
    expect(out.stdout).toContain(`Updated llm.prefer_local in ${tomlPath}`);
    // The write went to the config dir and NOWHERE else under the redirected roots — and left no
    // swap directory beside the file.
    expect(readdirSync(env.root)).toEqual(["config"]);
    expect(readdirSync(configDir)).toEqual(["nimbus.toml"]);
    out.reset();
    await runConfig(["get", "llm.prefer_local"]);
    expect(out.stdout).toBe("true\n");
  });

  it("'get' of a key the resolved file does not set prints (not set)", async () => {
    writeFileSync(join(configDir, "nimbus.toml"), "[llm]\nprefer_local = true\n");
    await runConfig(["get", "llm.local_model"]);
    expect(out.stdout).toBe("(not set)\n");
  });

  it("'edit' hands the editor exactly the resolved nimbus.toml path", async () => {
    process.env["EDITOR"] = "my-editor";
    const calls: Array<{ cmd: string; args: string[]; stdio: string }> = [];
    const spawnStub: SpawnFn = (cmd, args, opts) => {
      calls.push({ cmd, args, stdio: opts.stdio });
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit("close", 0);
      });
      return emitter;
    };
    await runConfig(["edit"], spawnStub);
    expect(calls).toEqual([
      { cmd: "my-editor", args: [join(configDir, "nimbus.toml")], stdio: "inherit" },
    ]);
  });

  it("'edit' rejects when the editor exits non-zero", async () => {
    process.env["EDITOR"] = "my-editor";
    const spawnStub: SpawnFn = () => {
      const emitter = new EventEmitter();
      queueMicrotask(() => {
        emitter.emit("close", 3);
      });
      return emitter;
    };
    await expect(runConfig(["edit"], spawnStub)).rejects.toThrow("my-editor exited with code 3");
  });
});
