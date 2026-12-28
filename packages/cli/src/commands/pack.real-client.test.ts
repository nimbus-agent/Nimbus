import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";

// Imported AFTER cli-mocks, so the gateway state and IPC client are the in-process fakes.
const { CliExit } = await import("../lib/cli-exit.ts");
const { installPackInteractive, runPack } = await import("./pack.ts");

const { stdoutChunks, stderrChunks, install, restore } = createStreamCapture();

function gateway(methods: string[], reply: unknown): void {
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: {
      call: async (method: string): Promise<unknown> => {
        methods.push(method);
        return reply;
      },
      connect: async (): Promise<void> => {},
      disconnect: async (): Promise<void> => {},
      onNotification: (): void => {},
    },
  });
}

describe("nimbus pack through the real gateway connection", () => {
  beforeEach(() => {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    install();
  });
  afterEach(() => {
    restore();
    clearFixture();
  });

  test("an unknown subcommand is a usage error before any connection", async () => {
    const methods: string[] = [];
    gateway(methods, {});
    await expect(runPack(["nope"])).rejects.toEqual(new CliExit(2));
    expect(stderrChunks.join("").toLowerCase()).toContain("usage:");
    expect(methods).toEqual([]);
  });

  test("list prints what the gateway answered", async () => {
    const methods: string[] = [];
    gateway(methods, { profile: "default", installed: [], available: [], skipped: [] });
    await runPack(["list"]);
    expect(methods).toEqual(["pack.list"]);
    expect(stdoutChunks.join("")).toContain("Profile: default");
  });

  test("an install with --yes is refused and reaches no method", async () => {
    const methods: string[] = [];
    gateway(methods, {});
    await expect(runPack(["install", "sre", "--yes"])).rejects.toEqual(new CliExit(1));
    expect(methods).toEqual([]);
    expect(stderrChunks.join("")).toContain("has no --yes");
  });

  test("without a running gateway the command fails", async () => {
    setFixture({});
    await expect(runPack(["list"])).rejects.toThrow("Gateway is not running");
    await expect(installPackInteractive("sre")).rejects.toThrow("Gateway is not running");
  });
});
