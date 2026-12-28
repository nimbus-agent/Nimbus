import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  clearFixture,
  FAKE_GATEWAY_STATE_PATH,
  FAKE_SOCKET_PATH,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { isolatePlatformEnv } from "../../test/helpers/isolate-platform-env.ts";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";
import { PASSPHRASE_NEEDS_TERMINAL } from "../lib/vault-unlock.ts";
import { requireProfilePaths } from "../paths.ts";

// What `nimbus start` does when the gateway does not come up.

const { awaitSpawnedGateway, runStart } = await import("./start.ts");

const out = captureOutput();
const ENV = ["NIMBUS_GATEWAY_EXECUTABLE", "NIMBUS_START_READY_TIMEOUT_MS"] as const;

let root: string;
let restoreEnv: () => void;
let restoreTty: () => void;
let saved: Array<string | undefined>;
let savedExitCode: typeof process.exitCode;

beforeEach(() => {
  out.reset();
  root = mkdtempSync(join(tmpdir(), "nimbus-start-run-"));
  saved = ENV.map((k) => process.env[k]);
  restoreEnv = isolatePlatformEnv(root);
  process.env["NIMBUS_CONFIG_DIR"] = join(root, "config");
  mkdirSync(join(root, "config"), { recursive: true });
  restoreTty = forceOwnerTty(false);
  savedExitCode = process.exitCode;
  process.exitCode = 0;
});

afterEach(() => {
  clearFixture();
  restoreTty();
  restoreEnv();
  ENV.forEach((k, i) => {
    const v = saved[i];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
  process.exitCode = savedExitCode ?? 0;
  rmSync(root, { recursive: true, force: true });
});

afterAll(() => {
  out.restore();
});

/** A gateway that cannot be launched: the launch resolver refuses it before anything is opened. */
function noGatewayBinary(): void {
  process.env["NIMBUS_GATEWAY_EXECUTABLE"] = join(root, "no-such-gateway");
}

describe("runStart when the gateway cannot start", () => {
  it("a launch failure says why, exits 1 and claims nothing started", async () => {
    noGatewayBinary();
    setFixture({});
    await runStart(["--no-wizard"]);
    expect(out.stderr).toContain("NIMBUS_GATEWAY_EXECUTABLE is set but file not found");
    expect(out.stdout).toContain("Could not start Gateway");
    expect(out.stdout).not.toContain("Gateway started");
    expect(process.exitCode).toBe(1);
  });

  it("a passphrase vault with no terminal refuses before any start is tried", async () => {
    noGatewayBinary();
    writeFileSync(
      join(root, "config", "nimbus.toml"),
      '[vault]\nbackend = "sealed-file"\nkey_source = "passphrase"\n',
    );
    setFixture({});
    await runStart([]);
    expect(out.stderr).toContain(PASSPHRASE_NEEDS_TERMINAL);
    expect(out.stdout).not.toContain("Starting Gateway");
    expect(process.exitCode).toBe(1);
  });

  it("a live pid that does not answer is warned about and its state file cleared", async () => {
    noGatewayBinary();
    writeFileSync(FAKE_GATEWAY_STATE_PATH, "{}");
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 7777 },
      processAlive: true,
      ipcClient: {
        call: async () => undefined,
        connect: async () => {
          throw new Error("ECONNREFUSED");
        },
        disconnect: async () => {},
      },
    });
    await runStart([]);
    expect(out.stdout).not.toContain("already running");
    expect(out.stderr).toContain("pid 7777, but its IPC socket is not reachable");
    expect(existsSync(FAKE_GATEWAY_STATE_PATH)).toBe(false);
  });

  // macOS: os.homedir() ignores a HOME set in-process, so the log would go to the real folder.
  it.skipIf(process.platform === "darwin")(
    "a gateway that exits at once is reported, with exit code 1",
    async () => {
      // Bun with no arguments prints its help and exits: a process that never binds the socket.
      process.env["NIMBUS_GATEWAY_EXECUTABLE"] = process.execPath;
      mkdirSync(requireProfilePaths().logDir, { recursive: true });
      setFixture({ processAlive: false });
      await runStart(["--no-wizard"]);
      expect(out.stderr).toContain("exited before binding");
      expect(out.stdout).not.toContain("Gateway started");
      expect(process.exitCode).toBe(1);
    },
  );
});

describe("awaitSpawnedGateway when ours never becomes ready", () => {
  const OURS = 4242;

  async function wait(fixture: Parameters<typeof setFixture>[0]) {
    process.env["NIMBUS_START_READY_TIMEOUT_MS"] = "1";
    setFixture(fixture);
    // The pid is made up: no signal may reach a real process.
    const kill = spyOn(process, "kill").mockImplementation(() => true);
    try {
      const paths = { socketPath: FAKE_SOCKET_PATH, runtimeDir: root } as Parameters<
        typeof awaitSpawnedGateway
      >[0];
      const result = await awaitSpawnedGateway(
        paths,
        { pid: OURS, logPath: join(root, "g.log"), logStartOffset: 0 },
        { start: () => {}, message: () => {}, stop: () => {} },
      );
      return { result, signals: kill.mock.calls.map((c) => [...c]) };
    } finally {
      kill.mockRestore();
    }
  }

  it("another launcher's gateway is kept and only ours is stopped", async () => {
    const r = await wait({
      gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 999 },
      processAlive: true,
      ipcClient: { call: async () => undefined, connect: () => {}, disconnect: () => {} },
    });
    expect(r.result).toBe("another");
    expect(r.signals).toEqual([[OURS, "SIGTERM"]]);
    expect(out.stdout).toContain("Gateway already running (pid 999)");
    expect(process.exitCode).toBe(0);
  });

  it("a hung gateway of ours is stopped and reported as a failure", async () => {
    const r = await wait({ processAlive: true });
    expect(r.result).toBe("failed");
    expect(r.signals).toEqual([[OURS, "SIGTERM"]]);
    expect(out.stderr).toContain("is still running but never bound");
    expect(process.exitCode).toBe(1);
  });
});
