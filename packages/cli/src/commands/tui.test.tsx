import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";

const replCalls: Array<string[]> = [];
mock.module("./repl.ts", () => ({
  runRepl: async (args: string[]): Promise<void> => {
    replCalls.push(args);
  },
}));

const mod = await import("./tui.tsx");
const { runTui } = mod;

const {
  stdoutChunks,
  stderrChunks,
  install: installStreamCapture,
  restore: restoreStreams,
} = createStreamCapture();

afterAll(() => {
  restoreStreams();
});

describe("runTui — usage", () => {
  beforeEach(() => {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    replCalls.length = 0;
    installStreamCapture();
  });
  afterEach(() => {
    clearFixture();
    restoreStreams();
  });

  it("prints help and returns when --help is passed", async () => {
    await runTui(["--help"]);
    expect(stdoutChunks.join("")).toContain("nimbus tui");
    expect(stdoutChunks.join("")).toContain("Falls back to");
  });

  it("prints help when -h is passed", async () => {
    await runTui(["-h"]);
    expect(stdoutChunks.join("")).toContain("nimbus tui");
  });
});

describe("runTui — gateway missing", () => {
  let originalExitCode: number | string | undefined;
  beforeEach(() => {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    replCalls.length = 0;
    installStreamCapture();
    originalExitCode = process.exitCode;
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    restoreStreams();
    // Bun ignores `process.exitCode = undefined`, so an unset code is restored as 0.
    process.exitCode = originalExitCode ?? 0;
  });

  it("writes onboarding hint to stderr and sets exitCode=1 when gateway is not running", async () => {
    setFixture({});
    await runTui([]);
    expect(stderrChunks.join("")).toContain("Gateway is not running");
    expect(stderrChunks.join("")).toContain("Start with: nimbus start");
    expect(process.exitCode).toBe(1);
    expect(replCalls).toHaveLength(0);
  });

  describe("--demo", () => {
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

    it("the not-running hint stays inside the demo root", async () => {
      setFixture({});
      await runTui([]);
      expect(stderrChunks.join("")).toContain("Gateway is not running (demo root)");
      expect(stderrChunks.join("")).toContain("Start with: nimbus --demo start");
      expect(process.exitCode).toBe(1);
      expect(replCalls).toHaveLength(0);
    });
  });
});

describe("runTui — fallback to REPL", () => {
  let origIsTty: PropertyDescriptor | undefined;

  beforeEach(() => {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    replCalls.length = 0;
    installStreamCapture();
    origIsTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
  });
  afterEach(() => {
    clearFixture();
    restoreStreams();
    if (origIsTty === undefined) {
      delete (process.stdout as unknown as { isTTY?: boolean }).isTTY;
    } else {
      Object.defineProperty(process.stdout, "isTTY", origIsTty);
    }
  });

  it("invokes runRepl with the original args when stdout is not a TTY", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await runTui(["--session", "s1"]);
    expect(stderrChunks.join("")).toContain("Unsuitable terminal detected");
    expect(stderrChunks.join("")).toContain("non-TTY");
    expect(stderrChunks.join("")).toContain("falling back to REPL");
    expect(replCalls).toHaveLength(1);
    expect(replCalls[0]).toEqual(["--session", "s1"]);
  });
});
