import { afterAll, afterEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";

const { runStatus } = await import("./status.ts");

const out = captureOutput();

afterEach(() => {
  clearFixture();
  out.reset();
});
afterAll(() => {
  out.restore();
});

// P2-15: a crashed gateway leaves gateway.json behind; `status` used to print the raw pipe error.
describe("nimbus status with a stale state file", () => {
  it("prints the friendly not-running line naming the stale pid, not the raw connect error", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 4242 },
      ipcClient: {
        call: async (): Promise<never> => {
          throw new Error("unreachable: call() must never run after a failed connect");
        },
        connect: () => {
          throw new Error("connect ENOENT");
        },
        disconnect: () => {},
      },
    });
    const err = await runStatus([]).then(
      () => new Error("expected a rejection"),
      (e: unknown) => e as Error,
    );
    expect(err.message).toContain("Gateway is not running. Start with: nimbus start");
    expect(err.message).toContain("pid 4242");
    expect(err.message).toContain("stale state file");
    expect(err.message).not.toContain("ENOENT");
    expect(out.stdout).toBe("");
  });
});
