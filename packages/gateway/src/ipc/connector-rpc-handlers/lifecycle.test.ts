import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRpcFixture, type RpcFixture } from "../../../test/helpers/rpc-harness.ts";
import { transitionHealth } from "../../connectors/health.ts";
import { RETIRED_CONNECTOR_REASON } from "../../connectors/retired-connectors.ts";
import { UnauthenticatedError } from "../../sync/types.ts";
import type { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { handleConnectorSetConfig } from "./config.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import {
  emitConfigChanged,
  handleConnectorPause,
  handleConnectorResume,
  handleConnectorSync,
  pauseConnector,
  resumeConnector,
} from "./lifecycle.ts";

let fixture: RpcFixture;

beforeEach(() => {
  fixture = createRpcFixture();
  fixture.localIndex.ensureConnectorSchedulerRegistration("github", 60_000, 1_700_000_000_000);
});

afterEach(() => {
  fixture.cleanup();
});

type StubScheduler = ConnectorRpcHandlerContext["syncScheduler"];

function makeStubScheduler(): {
  stub: StubScheduler;
  calls: { forced: string[]; full: boolean[]; queued: [string, boolean][] };
} {
  const calls = {
    forced: [] as string[],
    full: [] as boolean[],
    queued: [] as [string, boolean][],
  };
  const stub = {
    async forceSync(id: string, opts?: { full?: boolean }): Promise<void> {
      calls.forced.push(id);
      calls.full.push(opts?.full === true);
    },
    enqueueForceSync(id: string, opts?: { full?: boolean }): void {
      calls.queued.push([id, opts?.full === true]);
    },
  } as unknown as StubScheduler;
  return { stub, calls };
}

function buildCtx(
  rec: Record<string, unknown> | undefined,
  scheduler?: StubScheduler,
): ConnectorRpcHandlerContext {
  return {
    rec,
    vault: fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: scheduler,
    connectorMesh: undefined,
    notify: fixture.notify,
  };
}

describe("handleConnectorSync", () => {
  test("undefined syncScheduler -> -32603", async () => {
    try {
      await handleConnectorSync(buildCtx({ serviceId: "github" }));
      throw new Error("expected throw");
    } catch (e) {
      expect((e as ConnectorRpcError).rpcCode).toBe(-32603);
      expect((e as ConnectorRpcError).message).toContain("not available");
    }
  });

  test("unknown service -> -32602 (via requireRegisteredSchedulerServiceId)", async () => {
    const { stub: scheduler } = makeStubScheduler();
    try {
      await handleConnectorSync(buildCtx({ serviceId: "slack" }, scheduler));
      throw new Error("expected throw");
    } catch (e) {
      expect((e as ConnectorRpcError).rpcCode).toBe(-32602);
    }
  });

  test("happy path calls scheduler.forceSync", async () => {
    const { stub: scheduler, calls } = makeStubScheduler();
    const r = await handleConnectorSync(buildCtx({ serviceId: "github" }, scheduler));
    expect(r.kind).toBe("hit");
    expect(calls.forced).toEqual(["github"]);
  });

  // The handler clears nothing itself: a clear made before the forced run starts would be
  // overwritten by a run already in flight. It hands `full` to the scheduler, which clears the
  // cursor as the forced run starts.
  test("full: true is passed to forceSync, and the handler clears no cursor itself", async () => {
    const { stub: scheduler, calls } = makeStubScheduler();
    let cleared = false;
    fixture.localIndex.clearConnectorSyncCursor = (): void => {
      cleared = true;
    };
    const r = await handleConnectorSync(buildCtx({ serviceId: "github", full: true }, scheduler));
    expect(r.kind).toBe("hit");
    expect(cleared).toBe(false);
    expect(calls.forced).toEqual(["github"]);
    expect(calls.full).toEqual([true]);
  });

  test("wait: false queues the sync, says it was accepted and does not wait for it", async () => {
    const { stub: scheduler, calls } = makeStubScheduler();
    const r = await handleConnectorSync(
      buildCtx({ serviceId: "github", full: true, wait: false }, scheduler),
    );
    expect(r).toEqual({ kind: "hit", value: { ok: true, accepted: true } });
    expect(calls).toEqual({ forced: [], full: [], queued: [["github", true]] });
  });

  test("wait: false refuses a rate-limited service as a waiting call does", async () => {
    const { stub: scheduler, calls } = makeStubScheduler();
    transitionHealth(fixture.localIndex.getDatabase(), "github", {
      type: "rate_limited",
      retryAfter: new Date(Date.now() + 600_000),
    });
    const call = handleConnectorSync(buildCtx({ serviceId: "github", wait: false }, scheduler));
    await expect(call).rejects.toThrow("rate limited");
    expect(calls.queued).toEqual([]);
  });

  for (const [service, account] of [
    ["github", "github"],
    ["athena", "aws"],
  ] as const) {
    test(`a refused sign-in of ${service} names the command that signs in again`, async () => {
      fixture.localIndex.ensureConnectorSchedulerRegistration(service, 60_000, 1_700_000_000_000);
      const stub = {
        forceSync: async () => {
          throw new UnauthenticatedError("Sync HTTP 401: bad token");
        },
      } as unknown as StubScheduler;
      const err = await handleConnectorSync(buildCtx({ serviceId: service }, stub)).catch(
        (e: unknown) => e,
      );
      expect((err as Error).message).toBe(
        `Sync HTTP 401: bad token\nSign in again: nimbus connector auth ${account}`,
      );
    });
  }

  test("any other failure of the run is passed on as it is", async () => {
    const failure = new Error("Sync HTTP 500");
    const stub = {
      forceSync: async () => {
        throw failure;
      },
    } as unknown as StubScheduler;
    const run = handleConnectorSync(buildCtx({ serviceId: "github" }, stub));
    expect(await run.catch((e: unknown) => e)).toBe(failure);
  });

  test("full: false (or absent) asks forceSync for no full run", async () => {
    const { stub: scheduler, calls } = makeStubScheduler();
    let cleared = false;
    fixture.localIndex.clearConnectorSyncCursor = (): void => {
      cleared = true;
    };
    await handleConnectorSync(buildCtx({ serviceId: "github", full: false }, scheduler));
    await handleConnectorSync(buildCtx({ serviceId: "github" }, scheduler));
    expect(cleared).toBe(false);
    expect(calls.full).toEqual([false, false]);
  });

  test("during a rate limit it says for how long instead of waiting; after it, it runs", async () => {
    const { stub: scheduler, calls } = makeStubScheduler();
    const db = fixture.localIndex.getDatabase();
    const sync = () => handleConnectorSync(buildCtx({ serviceId: "github" }, scheduler));
    transitionHealth(db, "github", {
      type: "rate_limited",
      retryAfter: new Date(Date.now() + 119_000),
    });
    await expect(sync()).rejects.toThrow("github is rate limited for about 2 more minutes.");
    expect(calls.forced).toEqual([]);
    transitionHealth(db, "github", { type: "rate_limited", retryAfter: new Date(Date.now() - 1) });
    await sync();
    expect(calls.forced).toEqual(["github"]);
  });
});

describe("handleConnectorSync — gateway-side syncables", () => {
  // Regression: these four are registered with the scheduler by assemble.ts but
  // have no catalog entry, so the validator rejected every one of them with
  // "Invalid serviceId". That broke `nimbus connector sync filesystem` — the
  // command `nimbus init` and the README both hand a first-time user — and left
  // `init` unable to print a real file:line. Caught only by running the funnel
  // against a real gateway; the unit tests injected a fake sync.
  for (const id of ["filesystem", "blame", "openapi", "obsidian", "trivy"]) {
    test(`${id} is accepted once registered, and reaches forceSync`, async () => {
      fixture.localIndex.ensureConnectorSchedulerRegistration(id, 600_000, 1_700_000_000_000);
      const { stub: scheduler, calls } = makeStubScheduler();
      await handleConnectorSync(buildCtx({ serviceId: id }, scheduler));
      expect(calls.forced).toEqual([id]);
    });
  }

  test("a gateway-syncable id that is NOT registered is still rejected", async () => {
    // Being on the allowlist widens which NAMES are addressable; it must not
    // authorise a sync of something this machine never registered.
    const { stub: scheduler, calls } = makeStubScheduler();
    try {
      await handleConnectorSync(buildCtx({ serviceId: "obsidian" }, scheduler));
      throw new Error("expected throw");
    } catch (e) {
      expect((e as ConnectorRpcError).rpcCode).toBe(-32602);
      expect((e as ConnectorRpcError).message).toContain("Unknown connector");
    }
    expect(calls.forced).toEqual([]);
  });

  test("junk that merely looks local is still Invalid serviceId", async () => {
    const { stub: scheduler } = makeStubScheduler();
    try {
      await handleConnectorSync(buildCtx({ serviceId: "filesystem-v2" }, scheduler));
      throw new Error("expected throw");
    } catch (e) {
      expect((e as ConnectorRpcError).rpcCode).toBe(-32602);
      expect((e as ConnectorRpcError).message).toContain("Invalid serviceId");
    }
  });
});

/** A scheduler double that records pause/resume, standing in for SyncScheduler. */
function makePauseScheduler(): { stub: StubScheduler; calls: string[] } {
  const calls: string[] = [];
  const stub = {
    pause(id: string): void {
      calls.push(`pause:${id}`);
    },
    resume(id: string): void {
      calls.push(`resume:${id}`);
    },
  } as unknown as StubScheduler;
  return { stub, calls };
}

describe("pause / resume route to the scheduler when there is one", () => {
  test("handleConnectorPause and handleConnectorResume call the scheduler, not LocalIndex", () => {
    const { stub, calls } = makePauseScheduler();
    let touchedIndex = false;
    fixture.localIndex.pauseConnectorSync = (): void => {
      touchedIndex = true;
    };
    fixture.localIndex.resumeConnectorSync = (): void => {
      touchedIndex = true;
    };
    expect(handleConnectorPause(buildCtx({ serviceId: "github" }, stub)).kind).toBe("hit");
    expect(handleConnectorResume(buildCtx({ serviceId: "github" }, stub)).kind).toBe("hit");
    expect(calls).toEqual(["pause:github", "resume:github"]);
    expect(touchedIndex).toBe(false);
    expect(fixture.notifications.payloadsFor("connector.configChanged")).toHaveLength(2);
  });

  test("pauseConnector and resumeConnector call the scheduler when one is given", () => {
    const { stub, calls } = makePauseScheduler();
    pauseConnector("github", stub, fixture.localIndex);
    resumeConnector("github", stub, fixture.localIndex);
    expect(calls).toEqual(["pause:github", "resume:github"]);
  });

  test("emitConfigChanged sends nothing for a service with no status row", () => {
    emitConfigChanged(fixture.notify, fixture.localIndex, "never-registered");
    expect(fixture.notifications.payloadsFor("connector.configChanged")).toEqual([]);
  });
});

describe("the retired google_photos connector", () => {
  const REASON = RETIRED_CONNECTOR_REASON.google_photos;

  // With no scheduler row: the reason, not "Unknown connector".
  test("sync, resume and enable answer with why it was retired", async () => {
    const { stub, calls } = makeStubScheduler();
    const ctx = buildCtx({ serviceId: "google_photos", enabled: true }, stub);
    await expect(handleConnectorSync(ctx)).rejects.toThrow(REASON);
    expect(() => handleConnectorResume(ctx)).toThrow(REASON);
    expect(() => handleConnectorSetConfig(ctx)).toThrow(REASON);
    expect(calls.forced).toEqual([]);
  });

  test("a refused enable writes neither depth nor interval", () => {
    fixture.localIndex.ensureConnectorSchedulerRegistration("google_photos", 60_000, 1_000);
    const before = fixture.localIndex.persistedConnectorStatuses("google_photos")[0];
    expect(() =>
      handleConnectorSetConfig(
        buildCtx({
          serviceId: "google_photos",
          enabled: true,
          intervalMs: 120_000,
          depth: "summary",
        }),
      ),
    ).toThrow(REASON);
    expect(fixture.localIndex.persistedConnectorStatuses("google_photos")[0]).toEqual(before);
  });

  test("pause, and a setConfig that does not enable, still work", () => {
    fixture.localIndex.ensureConnectorSchedulerRegistration("google_photos", 60_000, 1_000);
    expect(handleConnectorPause(buildCtx({ serviceId: "google_photos" })).kind).toBe("hit");
    const r = handleConnectorSetConfig(
      buildCtx({ serviceId: "google_photos", enabled: false, intervalMs: 120_000 }),
    );
    expect(r.kind).toBe("hit");
  });
});
