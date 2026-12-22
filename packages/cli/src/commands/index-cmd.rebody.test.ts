import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runIndexCmd, setupIndexCmdTests } from "./testing/index-cmd.test-helpers.ts";

const { out } = setupIndexCmdTests();

describe("nimbus index rebody — argument parsing", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("help mentions the rebody subcommand", async () => {
    await runIndexCmd(["help"]);
    expect(out.stdout).toContain("nimbus index rebody");
  });

  it("without --dry-run / --yes prints planned action and returns without an IPC call", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          calls.push({ method, params });
          return { jobId: "unexpected" };
        },
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await runIndexCmd(["rebody", "--service", "notion"]);
    expect(out.stdout).toMatch(/Planned rebody/);
    expect(out.stdout).toMatch(/service = notion/);
    expect(out.stdout).toMatch(/--yes/);
    expect(calls).toHaveLength(0);
  });

  it("planned-action output includes --type and --limit when provided", async () => {
    await runIndexCmd(["rebody", "--type", "page", "--limit", "5"]);
    expect(out.stdout).toContain("type    = page");
    expect(out.stdout).toContain("limit   = 5");
  });

  it("rejects a non-numeric --limit before any IPC call, without swallowing the error", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          calls.push({ method, params });
          return { jobId: "unexpected" };
        },
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    await expect(runIndexCmd(["rebody", "--limit", "nope", "--dry-run"])).rejects.toThrow(
      /--limit must be a positive integer/,
    );
    expect(calls).toHaveLength(0);
  });

  it("rejects a zero/negative --limit before any IPC call", async () => {
    await expect(runIndexCmd(["rebody", "--limit", "0", "--dry-run"])).rejects.toThrow(
      /--limit must be a positive integer/,
    );
    await expect(runIndexCmd(["rebody", "--limit", "-3", "--dry-run"])).rejects.toThrow(
      /--limit must be a positive integer/,
    );
  });

  it("rejects a non-integer --limit", async () => {
    await expect(runIndexCmd(["rebody", "--limit", "2.5", "--dry-run"])).rejects.toThrow(
      /--limit must be a positive integer/,
    );
  });

  it("planned-action output includes --since when provided", async () => {
    await runIndexCmd(["rebody", "--service", "jira", "--since", "365"]);
    expect(out.stdout).toContain("since   = 365 days");
  });

  it("a well-formed but implausibly wide --since prints a typo warning", async () => {
    // 36500 days IS honoured — it is well-formed, so it cannot be rejected.
    // But it must not pass silently either: it is one keystroke away from 3650
    // and would spend hours of API quota.
    await runIndexCmd(["rebody", "--since", "36500"]);
    expect(out.stdout).toContain("since   = 36500 days");
    expect(out.stdout).toMatch(/over 10 years of history/);
  });

  it("a plausible --since prints no typo warning", async () => {
    await runIndexCmd(["rebody", "--since", "365"]);
    expect(out.stdout).not.toMatch(/over 10 years of history/);
  });

  it("rejects a malformed --since before any IPC call", async () => {
    // Same reasoning as --limit: this bounds real outbound API traffic, so a
    // typo must not silently become the connector's own 30-day window.
    const calls: Array<{ method: string; params: unknown }> = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          calls.push({ method, params });
          return { jobId: "unexpected" };
        },
        connect: async () => {},
        disconnect: async () => {},
        onNotification: () => {},
      },
    });
    for (const bad of ["abc", "0", "-5", "2.5"]) {
      await expect(runIndexCmd(["rebody", "--since", bad, "--dry-run"])).rejects.toThrow(
        /--since must be a positive integer/,
      );
    }
    expect(calls).toHaveLength(0);
  });
});

describe("nimbus index rebody — IPC flow (--dry-run)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("includes optional service/type/limit filters in the IPC params on a dry run", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-filters" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-filters",
            durationMs: 1,
            dryRun: true,
            pending: {},
            cannotImprove: [],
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
      "rebody",
      "--service",
      "notion",
      "--type",
      "page",
      "--limit",
      "3",
      "--dry-run",
    ]);
    expect(mock.calls[0]).toEqual({
      method: "index.rebody",
      params: { dryRun: true, service: "notion", type: "page", limit: 3 },
    });
    // The previous assertion is exact, so this is redundant by construction —
    // stated anyway because it is the property that matters: an unrequested
    // history widening must never be sent.
    expect(mock.calls[0]?.params).not.toHaveProperty("sinceDays");
  });

  it("forwards --since to the gateway as sinceDays", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-since" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-since",
            durationMs: 1,
            dryRun: true,
            pending: {},
            cannotImprove: [],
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
    await runIndexCmd(["rebody", "--service", "jira", "--since", "365", "--dry-run"]);
    expect(mock.calls[0]).toEqual({
      method: "index.rebody",
      params: { dryRun: true, service: "jira", sinceDays: 365 },
    });
  });

  it("rejects when index.rebodyError fires", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-err" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyError", {
            jobId: "job-rebody-err",
            code: -32602,
            message: "params.limit must be a positive finite number when provided",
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
    await expect(runIndexCmd(["rebody", "--dry-run"])).rejects.toThrow(
      /params\.limit must be a positive finite number/,
    );
  });

  it("rejects when the initial index.rebody call throws", async () => {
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
    await expect(runIndexCmd(["rebody", "--dry-run"])).rejects.toThrow(/network down/);
  });

  it("--json suppresses progress/text lines and emits one JSON line at done", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-json" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-json",
            durationMs: 2,
            dryRun: true,
            pending: { slack: 1 },
            cannotImprove: [],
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
    await runIndexCmd(["rebody", "--dry-run", "--json"]);
    expect(out.stdout).not.toMatch(/pending bodies:/);
    const trimmed = out.stdout.trim().split("\n").pop() ?? "";
    expect(JSON.parse(trimmed)).toEqual({
      jobId: "job-rebody-json",
      durationMs: 2,
      dryRun: true,
      pending: { slack: 1 },
      cannotImprove: [],
    });
  });
});
