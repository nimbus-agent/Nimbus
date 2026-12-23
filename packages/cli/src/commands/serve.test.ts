import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

import {
  clearFixture,
  FAKE_SOCKET_PATH,
  fakePath,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";

const mod = await import("./serve.ts");
const { parseServeArgs, runServe, takeFlag } = mod;

const realSpawnGatewayMod = await import("../lib/spawn-gateway.ts");
const realSpawnGatewayFn = realSpawnGatewayMod.spawnGateway;
const realStripInspectorEnv = realSpawnGatewayMod.stripInspectorEnv;

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("takeFlag", () => {
  it("returns the value following the flag", () => {
    expect(takeFlag(["--port", "1234"], "--port")).toBe("1234");
  });
  it("returns undefined when flag absent", () => {
    expect(takeFlag(["foo"], "--port")).toBeUndefined();
  });
  it("returns undefined when flag is last arg", () => {
    expect(takeFlag(["--port"], "--port")).toBeUndefined();
  });
});

describe("parseServeArgs", () => {
  it("returns help on `help`", () => {
    expect(parseServeArgs(["help"])).toEqual({ kind: "help" });
  });
  it("returns help on `--help`", () => {
    expect(parseServeArgs(["--help"])).toEqual({ kind: "help" });
  });
  it("returns help on `-h`", () => {
    expect(parseServeArgs(["-h"])).toEqual({ kind: "help" });
  });
  it("defaults to port 7474 when no flag and no env", () => {
    expect(parseServeArgs([])).toEqual({ kind: "serve", port: 7474 });
  });
  it("--port flag overrides default", () => {
    expect(parseServeArgs(["--port", "9000"])).toEqual({ kind: "serve", port: 9000 });
  });
  it("env NIMBUS_HTTP_PORT is used when --port absent", () => {
    expect(parseServeArgs([], "8888")).toEqual({ kind: "serve", port: 8888 });
  });
  it("--port flag beats env when both supplied", () => {
    expect(parseServeArgs(["--port", "1111"], "2222")).toEqual({ kind: "serve", port: 1111 });
  });
  it("env value is trimmed", () => {
    expect(parseServeArgs([], "  9090  ")).toEqual({ kind: "serve", port: 9090 });
  });
  it("rejects non-numeric port", () => {
    expect(() => parseServeArgs(["--port", "abc"])).toThrow(/Invalid port/);
  });
  it("rejects port 0", () => {
    expect(() => parseServeArgs(["--port", "0"])).toThrow(/Invalid port/);
  });
  it("rejects port > 65535", () => {
    expect(() => parseServeArgs(["--port", "70000"])).toThrow(/Invalid port/);
  });
});

describe("runServe dispatcher", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints help and returns early on `--help`", async () => {
    setFixture({});
    await runServe(["--help"]);
    expect(out.stdout).toContain("nimbus serve");
    expect(out.stdout).toContain("--port");
  });

  it("throws when gateway state is present + pid alive", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 1234 },
      processAlive: true,
    });
    await expect(runServe(["--port", "7474"])).rejects.toThrow(/already running/i);
  });

  // I-3(b) (final review, 2026-09-18): a demo-rooted gateway ignores --port/NIMBUS_HTTP_PORT and
  // never serves the HTTP API, so printing "HTTP: http://127.0.0.1:.../v1/items" was a lie —
  // possibly pointing at the REAL gateway's port. `nimbus --demo serve` must refuse before
  // spawning anything, never reaching `ensureGatewayDirs`/spawn.
  describe("--demo refusal (I-3b)", () => {
    const originalDemo = process.env["NIMBUS_DEMO"];
    const originalConfigDir = process.env["NIMBUS_CONFIG_DIR"];
    const originalSocket = process.env["NIMBUS_GATEWAY_SOCKET"];

    beforeEach(() => {
      delete process.env["NIMBUS_CONFIG_DIR"];
      delete process.env["NIMBUS_GATEWAY_SOCKET"];
      process.env["NIMBUS_DEMO"] = "1";
    });
    afterEach(() => {
      if (originalDemo === undefined) delete process.env["NIMBUS_DEMO"];
      else process.env["NIMBUS_DEMO"] = originalDemo;
      if (originalConfigDir === undefined) delete process.env["NIMBUS_CONFIG_DIR"];
      else process.env["NIMBUS_CONFIG_DIR"] = originalConfigDir;
      if (originalSocket === undefined) delete process.env["NIMBUS_GATEWAY_SOCKET"];
      else process.env["NIMBUS_GATEWAY_SOCKET"] = originalSocket;
    });

    it("refuses before spawning anything, with a demo-root HTTP API message", async () => {
      setFixture({});
      await expect(runServe(["--port", "7474"])).rejects.toThrow(/demo root has no HTTP API/i);
    });
  });
});

describe("runServe spawn path (mocked ../lib/spawn-gateway.ts)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    mock.module("../lib/spawn-gateway.ts", () => ({
      spawnGateway: realSpawnGatewayFn,
      stripInspectorEnv: realStripInspectorEnv,
    }));
    clearFixture();
  });

  it("spawns + prints HTTP/socket/log lines when gateway is not running", async () => {
    mock.module("../lib/spawn-gateway.ts", () => ({
      spawnGateway: async (): Promise<{
        pid: number;
        logPath: string;
        logStartOffset: number;
      }> => ({
        pid: 4242,
        logPath: fakePath("nimbus-test.log"),
        logStartOffset: 0,
      }),
      stripInspectorEnv: realStripInspectorEnv,
    }));
    setFixture({});
    await runServe(["--port", "7474"], async () => "ready");
    expect(out.stdout).toContain("HTTP:");
    expect(out.stdout).toContain("Socket:");
    expect(out.stdout).toContain("Log:");

    // A gateway that exits at once, as one whose vault did not open does, was never started.
    const origExitCode = process.exitCode;
    try {
      for (const run of [() => runServe([]), () => runServe([], async () => "another")]) {
        out.reset();
        process.exitCode = 0;
        setFixture({ processAlive: false });
        await run();
        expect(process.exitCode).toBe(1);
        expect(out.stdout).not.toContain("HTTP:");
      }
    } finally {
      process.exitCode = origExitCode ?? 0;
    }
  });

  it("sets process.exitCode = 1 when spawn rejects", async () => {
    const origExitCode = process.exitCode;
    process.exitCode = 0;
    mock.module("../lib/spawn-gateway.ts", () => ({
      spawnGateway: async (): Promise<never> => {
        throw new Error("boom");
      },
      stripInspectorEnv: realStripInspectorEnv,
    }));
    setFixture({});
    await runServe(["--port", "7474"]);
    expect(out.stderr).toContain("boom");
    expect(process.exitCode).toBe(1);
    process.exitCode = origExitCode;
  });
});
