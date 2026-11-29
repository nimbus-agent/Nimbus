import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";

// `nimbus egress prune` with nobody to answer (OR-P2-NOTTY, P2-05): split out of prove.test.ts.
// Imported AFTER cli-mocks installs the gateway-process / ipc-client module mocks.
const { runEgress } = await import("./prove.ts");

const wiredGateway = (call: unknown): void => {
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: { call, connect: () => {}, disconnect: () => {} },
  });
};

const out = captureOutput();
afterAll(() => {
  out.restore();
});

describe("runEgress prune with nobody to answer", () => {
  let restoreTty: () => void = () => {};
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
    restoreTty = forceOwnerTty();
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
    restoreTty();
  });

  it("an unanswered prompt prints `no answer`, never `denied`, and removes nothing", async () => {
    const ipc = createMockIpcClient([{ approved: false, prunedCount: 0, noAnswer: true }]);
    wiredGateway(ipc.client.call);
    await runEgress(["prune", "--before", "1700"]);
    expect(out.stdout).toContain("no answer (the prompt timed out)");
    expect(out.stdout).not.toContain("denied");
    expect(process.exitCode).toBe(1);
  });

  it("with no interactive terminal nothing is sent: exit 2 and the refusal (P2-05)", async () => {
    restoreTty();
    restoreTty = forceOwnerTty(false);
    const ipc = createMockIpcClient([{ approved: true, prunedCount: 4 }]);
    wiredGateway(ipc.client.call);
    const realWrite = process.stderr.write.bind(process.stderr);
    let err = "";
    process.stderr.write = ((c: string | Uint8Array): boolean => {
      err += String(c);
      return true;
    }) as typeof process.stderr.write;
    try {
      await runEgress(["prune", "--older-than", "3650d"]);
    } finally {
      process.stderr.write = realWrite;
    }
    expect(err).toContain("nimbus egress prune needs an interactive terminal for owner approval");
    expect(ipc.calls).toHaveLength(0);
    expect(process.exitCode).toBe(2);
  });
});
