import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";

const { runConnector } = await import("./connector.ts");

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runConnector status trivy (Phase 12 slice 3, T9)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints the preflight reason the scheduler paused the connector with", async () => {
    // Mirrors TRIVY_DISABLED_REASON in gateway/src/connectors/trivy/trivy-preflight.ts (the cli never
    // imports the gateway); the gateway test pins that constant to this same literal.
    const reason = "Trivy is disabled ([trivy] enabled = false)";
    const row = {
      serviceId: "trivy",
      status: "paused",
      lastSyncAt: null,
      nextSyncAt: null,
      intervalMs: 86_400_000,
      itemCount: 0,
      lastError: `connector paused: ${reason}`,
      consecutiveFailures: 0,
    };
    const ipc = createMockIpcClient([row]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["status", "trivy"]);
    expect(ipc.calls[0]).toEqual({ method: "connector.status", params: { serviceId: "trivy" } });
    expect(out.stdout).toContain('"serviceId": "trivy"');
    expect(out.stdout).toContain(reason);
  });
});
