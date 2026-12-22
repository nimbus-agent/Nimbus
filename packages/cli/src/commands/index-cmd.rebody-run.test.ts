import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runIndexCmd, setupIndexCmdTests } from "./testing/index-cmd.test-helpers.ts";

const { out } = setupIndexCmdTests();

describe("nimbus index rebody — IPC flow (--yes, real run)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("streams progress and prints the before/after pending transition + warnings", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-real" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyProgress", {
            jobId: "job-rebody-real",
            done: 1,
            total: 2,
            service: "github",
          });
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-real",
            durationMs: 100,
            dryRun: false,
            targeted: ["github", "notion"],
            succeeded: 1,
            failed: 1,
            failedServices: ["notion"],
            warnings: [
              "notion: forceSync failed, but its watermark was already cleared — the next " +
                "scheduled sync will perform the same re-walk automatically, unprompted.",
            ],
            cannotImprove: ["notion"],
            pendingBefore: { github: 10, notion: 4210 },
            pendingAfter: { github: 0, notion: 4210 },
          });
        }, 0);
      }
      return r;
    };
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: wrappedCall,
        connect: async () => {},
        disconnect: async () => {},
        onNotification: (e: string, h: (params: unknown) => void): void => {
          (
            mock.client as unknown as {
              onNotification: (e: string, h: (params: unknown) => void) => void;
            }
          ).onNotification(e, h);
        },
      },
    });
    await runIndexCmd(["rebody", "--yes"]);
    expect(mock.calls[0]).toEqual({
      method: "index.rebody",
      params: { dryRun: false },
    });
    expect(out.stdout).toMatch(/progress: 1\/2 \(github\)/);
    expect(out.stdout).toMatch(/github: 10 -> 0/);
    expect(out.stdout).toMatch(/notion: 4210 -> 4210/);
    expect(out.stdout).toMatch(/cannot improve: notion/);
    expect(out.stdout).toMatch(/targeted 2 service\(s\); succeeded 1; failed 1/);
    expect(out.stderr).toMatch(/WARN: notion: forceSync failed/);
  });

  it("prints 'none' when both pendingBefore and pendingAfter are empty", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-real-empty" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-real-empty",
            durationMs: 1,
            dryRun: false,
            targeted: [],
            succeeded: 0,
            failed: 0,
            failedServices: [],
            warnings: [],
            cannotImprove: [],
            pendingBefore: {},
            pendingAfter: {},
          });
        }, 0);
      }
      return r;
    };
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: wrappedCall,
        connect: async () => {},
        disconnect: async () => {},
        onNotification: (e: string, h: (params: unknown) => void): void => {
          (
            mock.client as unknown as {
              onNotification: (e: string, h: (params: unknown) => void) => void;
            }
          ).onNotification(e, h);
        },
      },
    });
    await runIndexCmd(["rebody", "--yes"]);
    expect(out.stdout).toMatch(/pending bodies: none\./);
    expect(out.stdout).toMatch(/targeted 0 service\(s\); succeeded 0; failed 0/);
    expect(out.stderr).not.toMatch(/WARN/);
  });

  it("includes optional service/type/limit filters in the real-run IPC params", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-real-filters" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-real-filters",
            durationMs: 1,
            dryRun: false,
            targeted: ["slack"],
            succeeded: 1,
            failed: 0,
            failedServices: [],
            warnings: [],
            cannotImprove: [],
            pendingBefore: { slack: 5 },
            pendingAfter: { slack: 5 },
          });
        }, 0);
      }
      return r;
    };
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: wrappedCall,
        connect: async () => {},
        disconnect: async () => {},
        onNotification: (e: string, h: (params: unknown) => void): void => {
          (
            mock.client as unknown as {
              onNotification: (e: string, h: (params: unknown) => void) => void;
            }
          ).onNotification(e, h);
        },
      },
    });
    await runIndexCmd(["rebody", "--service", "slack", "--limit", "1", "--yes"]);
    expect(mock.calls[0]).toEqual({
      method: "index.rebody",
      params: { dryRun: false, service: "slack", limit: 1 },
    });
  });

  it("rejects when the initial index.rebody call throws on a real run", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async () => {
          throw new Error("network down");
        },
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await expect(runIndexCmd(["rebody", "--yes"])).rejects.toThrow(/network down/);
  });

  it("buffers and still renders a progress notification that arrives BEFORE the RPC response assigns jobId (no drop, no hang)", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-race" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      if (m === "index.rebody") {
        // Emitted BEFORE the base call resolves — jobId is not yet known client-side. The old
        // (buggy) streamRebody dropped this silently (`jobId === undefined` at delivery time);
        // a correct client buffers it and renders it once jobId is known. Without the fix this
        // also leaves the returned promise unresolved (index.rebodyDone would be dropped too),
        // so this test times out rather than merely failing an assertion on a regression.
        mock.emit("index.rebodyProgress", {
          jobId: "job-rebody-race",
          done: 1,
          total: 3,
          service: "slack",
        });
        mock.emit("index.rebodyDone", {
          jobId: "job-rebody-race",
          durationMs: 5,
          dryRun: false,
          targeted: ["slack"],
          succeeded: 1,
          failed: 0,
          failedServices: [],
          warnings: [],
          cannotImprove: [],
          pendingBefore: { slack: 1 },
          pendingAfter: { slack: 0 },
        });
      }
      return baseClient.call(m, p);
    };
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: wrappedCall,
        connect: async () => {},
        disconnect: async () => {},
        onNotification: (e: string, h: (params: unknown) => void): void => {
          (
            mock.client as unknown as {
              onNotification: (e: string, h: (params: unknown) => void) => void;
            }
          ).onNotification(e, h);
        },
      },
    });
    await runIndexCmd(["rebody", "--yes"]);
    expect(out.stdout).toMatch(/progress: 1\/3 \(slack\)/);
    expect(out.stdout).toMatch(/slack: 1 -> 0/);
  }, 2000);
});
