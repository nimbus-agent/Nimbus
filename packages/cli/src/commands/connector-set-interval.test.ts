import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";

const { runConnector } = await import("./connector.ts");

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runConnector set-interval", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("converts a duration string and dispatches connector.setInterval", async () => {
    const ipc = createMockIpcClient([{ ok: true }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["set-interval", "github", "5m"]);
    expect(ipc.calls[0]?.method).toBe("connector.setInterval");
    const params = ipc.calls[0]?.params as { serviceId: string; intervalMs: number };
    expect(params.serviceId).toBe("github");
    expect(params.intervalMs).toBe(5 * 60 * 1000);
    expect(out.stdout).toContain("Interval set: github → 5m");
  });

  it("throws when both args are missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runConnector(["set-interval"])).rejects.toThrow(
      "Usage: nimbus connector set-interval",
    );
  });
});
