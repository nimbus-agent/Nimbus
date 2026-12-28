import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runIndexCmd, setupIndexCmdTests } from "./testing/index-cmd.test-helpers.ts";

const { out } = setupIndexCmdTests();

describe("nimbus index rebody — IPC flow (--dry-run)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("throws when gateway is not running", async () => {
    setFixture({});
    await expect(runIndexCmd(["rebody", "--dry-run"])).rejects.toThrow(/Gateway is not running/);
  });

  it("prints pending counts, cannotImprove, and the re-walk caveat", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-dry" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-dry",
            durationMs: 5,
            dryRun: true,
            pending: { notion: 4210, slack: 122 },
            cannotImprove: ["notion"],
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
    await runIndexCmd(["rebody", "--dry-run"]);
    expect(mock.calls[0]).toEqual({
      method: "index.rebody",
      params: { dryRun: true },
    });
    expect(out.stdout).toMatch(/pending bodies: notion 4210, slack 122/);
    expect(out.stdout).toMatch(/cannot improve: notion/);
    expect(out.stdout).toMatch(/re-walk the ENTIRE/);
    // No pendingMeta in this payload — the metadata line must stay absent
    // rather than print an empty or zero row.
    expect(out.stdout).not.toMatch(/pending metadata/);
  });

  it("prints the metadata pending counts separately from the body counts", async () => {
    // The two reasons are never summed: a caller must be able to tell whether
    // it is bodies or connector metadata that is still missing.
    const mock = createMockIpcClient([{ jobId: "job-rebody-meta" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-meta",
            durationMs: 5,
            dryRun: true,
            pending: { slack: 12 },
            pendingMeta: { jira: 340, linear: 88 },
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
    await runIndexCmd(["rebody", "--dry-run"]);
    expect(out.stdout).toMatch(/pending bodies: slack 12/);
    expect(out.stdout).toMatch(/pending metadata: jira 340, linear 88/);
  });

  // FIX 5: `pagerduty` is the first `cannotImprove` service that ALSO has recoverable
  // metadata — the "cannot improve" line must not read as "don't bother running this"
  // when the exact command it names (`nimbus index rebody --service pagerduty`) IS the
  // recovery path for its actor-email metadata.
  it("qualifies cannotImprove for a service that also has recoverable metadata, instead of telling the caller not to bother", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-pagerduty" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-pagerduty",
            durationMs: 5,
            dryRun: true,
            pending: {},
            pendingMeta: { pagerduty: 40 },
            cannotImprove: ["pagerduty"],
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
    await runIndexCmd(["rebody", "--dry-run"]);
    expect(out.stdout).toMatch(/pending metadata: pagerduty 40/);
    // The un-qualified "cannot improve: pagerduty — ... will not change this count." line
    // must NOT appear — that phrasing is exactly the "don't bother" reading this fix removes.
    expect(out.stdout).not.toMatch(/^cannot improve: pagerduty/m);
    expect(out.stdout).toMatch(
      /pagerduty.*do not yet index full bodies.*pending metadata to recover/s,
    );
  });

  it("prints the metadata transition and the retained-window warning on a failed --since run", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-real" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-real",
            durationMs: 5,
            dryRun: false,
            targeted: ["jira"],
            succeeded: 0,
            failed: 1,
            failedServices: ["jira"],
            warnings: ["jira: forceSync failed"],
            pendingBefore: { jira: 5 },
            pendingAfter: { jira: 5 },
            pendingMetaBefore: { jira: 340 },
            pendingMetaAfter: { jira: 340 },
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
    await runIndexCmd(["rebody", "--service", "jira", "--since", "365", "--yes"]);
    expect(out.stdout).toMatch(/pending metadata \(before -> after\):/);
    expect(out.stdout).toMatch(/jira: 340 -> 340/);
    // Both halves of the retained-floor fact: the retry keeps the wide window,
    // and a restart silently drops it.
    expect(out.stderr).toMatch(/--since 365-day window is held in gateway memory/);
    expect(out.stderr).toMatch(/restart drops it back/);
  });

  it("prints 'none' when nothing is pending on a dry run", async () => {
    const mock = createMockIpcClient([{ jobId: "job-rebody-empty" }]);
    const baseClient = mock.client as unknown as {
      call: (m: string, p: unknown) => Promise<unknown>;
    };
    const wrappedCall = async (m: string, p: unknown): Promise<unknown> => {
      const r = await baseClient.call(m, p);
      if (m === "index.rebody") {
        setTimeout(() => {
          mock.emit("index.rebodyDone", {
            jobId: "job-rebody-empty",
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
    await runIndexCmd(["rebody", "--dry-run"]);
    expect(out.stdout).toMatch(/pending bodies: none\./);
    expect(out.stdout).not.toMatch(/cannot improve:/);
  });
});
