import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createDeclaringMockIpcClient } from "../../test/helpers/mock-ipc-client-declaring.ts";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";

// Split out of workflow.test.ts (which may not grow): the in-flight consent answer, at a terminal.
// The prompt handler declines with no interactive terminal (OR-P2-NOTTY backstop), so these tests
// stand in for a person at one.
const { runWorkflowCli } = await import("./workflow.ts");

/** Yield a macrotask so every pending microtask chain (connect → call → handler) settles. */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const out = captureOutput();
afterAll(() => {
  out.restore();
});

describe("runWorkflowCli run — consent at a terminal", () => {
  let restoreOwnerTty: () => void = () => {};
  beforeEach(() => {
    out.reset();
    restoreOwnerTty = forceOwnerTty();
  });
  afterEach(() => {
    clearFixture();
    restoreOwnerTty();
  });

  it("answers consent WHILE workflow.run is still in flight", async () => {
    // The ordering the Gateway's gate requires: a HITL step raises `consent.request`
    // from inside the pending `workflow.run` and blocks on `consent.respond`, so the
    // approval has to reach it before the call resolves — not merely at some point.
    const handlers = new Map<string, (params: unknown) => void>();
    let releaseRun = (): void => {};
    const runPending = new Promise<{ ok: boolean }>((resolve) => {
      releaseRun = () => {
        resolve({ ok: true });
      };
    });
    const ipc = createDeclaringMockIpcClient([runPending, { ok: true }], handlers);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clackAnswer: true,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
        onNotification: ipc.client.onNotification,
      },
    });

    const done = runWorkflowCli(["run", "deploy"]);
    await flush();
    expect(ipc.calls.map((c) => c.method)).toEqual(["workflow.run"]);

    handlers.get("consent.request")?.({ requestId: "req-1", prompt: "Deploy to prod?" });
    await flush();

    // Approved before the gated run resolved.
    expect(ipc.calls.find((c) => c.method === "consent.respond")?.params).toEqual({
      requestId: "req-1",
      approved: true,
      answerSource: "human",
    });

    releaseRun();
    await done;
  });
});
