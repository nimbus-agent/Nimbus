import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runIndexCmd, setupIndexCmdTests } from "./testing/index-cmd.test-helpers.ts";

const { out } = setupIndexCmdTests();

describe("nimbus index reembed — IPC flow (--yes)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("throws when gateway is not running", async () => {
    setFixture({});
    await expect(
      runIndexCmd(["reembed", "--model", "Xenova/all-MiniLM-L6-v2", "--yes"]),
    ).rejects.toThrow(/Gateway is not running/);
  });

  it("issues index.reembed and resolves on index.reembedDone", async () => {
    const mock = createMockIpcClient([{ jobId: "job-1" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.reembed") {
        setTimeout(() => {
          mock.emit("index.reembedProgress", {
            jobId: "job-1",
            done: 5,
            total: 10,
            skipped: 0,
          });
          mock.emit("index.reembedDone", {
            jobId: "job-1",
            succeeded: 9,
            skipped: 1,
            durationMs: 100,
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
    await runIndexCmd(["reembed", "--model", "Xenova/all-MiniLM-L6-v2", "--yes"]);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toEqual({
      method: "index.reembed",
      params: { model: "Xenova/all-MiniLM-L6-v2", dryRun: false },
    });
    expect(out.stdout).toMatch(/progress: 5\/10/);
    expect(out.stdout).toMatch(/Reembedded 9 item/);
    expect(out.stdout).toMatch(/skipped 1/);
  });

  it("includes optional itemType/service/limit/batchSize in the IPC params", async () => {
    const mock = createMockIpcClient([{ jobId: "job-2" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.reembed") {
        setTimeout(() => {
          mock.emit("index.reembedDone", {
            jobId: "job-2",
            succeeded: 0,
            skipped: 0,
            durationMs: 1,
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
    await runIndexCmd([
      "reembed",
      "--model",
      "openai:text-embedding-3-small",
      "--item-type",
      "slack:message",
      "--service",
      "slack",
      "--limit",
      "50",
      "--batch-size",
      "16",
      "--yes",
    ]);
    expect(mock.calls[0]).toEqual({
      method: "index.reembed",
      params: {
        model: "openai:text-embedding-3-small",
        dryRun: false,
        itemType: "slack:message",
        service: "slack",
        limit: 50,
        batchSize: 16,
      },
    });
  });

  it("--dry-run path emits done with dryRun:true + prints the planned-count line", async () => {
    const mock = createMockIpcClient([{ jobId: "job-dry" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.reembed") {
        setTimeout(() => {
          mock.emit("index.reembedDone", {
            jobId: "job-dry",
            succeeded: 0,
            skipped: 0,
            durationMs: 0,
            dryRun: true,
            planned: 42,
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
    await runIndexCmd(["reembed", "--model", "Xenova/all-MiniLM-L6-v2", "--dry-run"]);
    expect(mock.calls[0]?.params).toMatchObject({ dryRun: true });
    expect(out.stdout).toMatch(/Dry run: 42 item/);
  });

  it("--json suppresses progress lines and emits one JSON line at done", async () => {
    const mock = createMockIpcClient([{ jobId: "job-json" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.reembed") {
        setTimeout(() => {
          mock.emit("index.reembedProgress", {
            jobId: "job-json",
            done: 1,
            total: 3,
            skipped: 0,
          });
          mock.emit("index.reembedDone", {
            jobId: "job-json",
            succeeded: 3,
            skipped: 0,
            durationMs: 10,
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
    await runIndexCmd(["reembed", "--model", "Xenova/all-MiniLM-L6-v2", "--yes", "--json"]);
    expect(out.stdout).not.toMatch(/progress: /);
    const trimmed = out.stdout.trim().split("\n").pop() ?? "";
    expect(JSON.parse(trimmed)).toEqual({
      jobId: "job-json",
      succeeded: 3,
      skipped: 0,
      durationMs: 10,
    });
  });

  it("rejects when index.reembedError fires", async () => {
    const mock = createMockIpcClient([{ jobId: "job-err" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.reembed") {
        setTimeout(() => {
          mock.emit("index.reembedError", {
            jobId: "job-err",
            code: 1,
            message: "openai.api_key missing",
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
    await expect(
      runIndexCmd(["reembed", "--model", "openai:text-embedding-3-small", "--yes"]),
    ).rejects.toThrow(/openai\.api_key missing/);
  });

  it("rejects when the initial index.reembed call throws", async () => {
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
    await expect(
      runIndexCmd(["reembed", "--model", "Xenova/all-MiniLM-L6-v2", "--yes"]),
    ).rejects.toThrow(/network down/);
  });

  it("buffers and still renders a progress notification that arrives BEFORE the RPC response assigns jobId (no drop, no hang)", async () => {
    const mock = createMockIpcClient([{ jobId: "job-race" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      if (m === "index.reembed") {
        // Emitted BEFORE the base call resolves: at this instant the client has not yet
        // learned jobId. The old (buggy) client dropped this silently; a correct client
        // buffers it and renders it once jobId is known.
        mock.emit("index.reembedProgress", {
          jobId: "job-race",
          done: 1,
          total: 4,
          skipped: 0,
        });
        mock.emit("index.reembedDone", {
          jobId: "job-race",
          succeeded: 4,
          skipped: 0,
          durationMs: 5,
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
    await runIndexCmd(["reembed", "--model", "Xenova/all-MiniLM-L6-v2", "--yes"]);
    expect(out.stdout).toMatch(/progress: 1\/4/);
    expect(out.stdout).toMatch(/Reembedded 4 item/);
  }, 2000);
});
