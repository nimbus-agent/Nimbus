import { describe, expect, test } from "bun:test";
import { DEFAULT_ONCALL_PUSH_CONFIG } from "../config/oncall-push-toml.ts";
import { markSynced, writePagerdutyShift } from "../incident/__fixtures__/index-writers.ts";
import {
  writeJsmAlert,
  writeMonteCarloIncident,
  writeSentryIssue,
} from "../incident/__fixtures__/trigger-writers.ts";
import { PushRetryRefusedError } from "./push-runner.ts";
import { PushStore } from "./push-store.ts";
import {
  failingRecords,
  HOUR,
  resolver,
  setupPushRunnerTests,
  T0,
} from "./testing/push-runner.test-helpers.ts";

const scene = setupPushRunnerTests();
const { realRecords, makeRunner } = scene;

const RETRY_WIDE = {
  ...DEFAULT_ONCALL_PUSH_CONFIG,
  sources: ["pagerduty", "jira", "sentry", "montecarlo"],
  severities: ["p1", "fatal", "SEV-1"],
};

/** The owner is on call for PSVC now, on fresh data. */
function onCallNow(over: { isMe?: boolean; fetchedAtMs?: number } = {}): void {
  markSynced(scene.db, "pagerduty", T0);
  writePagerdutyShift(scene.db, {
    startMs: T0 - HOUR,
    endMs: T0 + HOUR,
    fetchedAtMs: over.fetchedAtMs ?? T0 - 60_000,
    isMe: over.isMe ?? true,
    serviceIds: ["PSVC"],
  });
}

describe("push runner retry", () => {
  async function failedRow(): Promise<void> {
    await makeRunner({ records: failingRecords() }).runner.run("pagerduty");
  }

  test("refused on ok and on missing; a failed row becomes ok in place with a re-assembled record", async () => {
    await failedRow();
    const { runner, delivered } = makeRunner({ now: () => T0 + 5000 });
    await expect(runner.retry("pagerduty:NOPE")).rejects.toBeInstanceOf(PushRetryRefusedError);
    const row = await runner.retry("pagerduty:PA");
    expect(row).toMatchObject({ status: "ok", createdAt: T0, retriedAt: T0 + 5000 });
    expect(row.sessionId).toMatch(/^incident:inc_[0-9a-f]{16}:v1$/);
    expect(delivered).toHaveLength(1);
    await expect(runner.retry("pagerduty:PA")).rejects.toMatchObject({
      code: "ERR_ONCALL_PUSH_NOT_FAILED",
    });
  });

  test("two concurrent retries share ONE attempt: one assembly, one delivery", async () => {
    await failedRow();
    const { runner, delivered } = makeRunner();
    const [a, b] = await Promise.all([runner.retry("pagerduty:PA"), runner.retry("pagerduty:PA")]);
    expect(a).toEqual(b);
    expect(a.status).toBe("ok");
    expect(scene.engineCalls).toEqual(["pagerduty:PA"]);
    expect(delivered).toHaveLength(1);
    await expect(runner.retry("pagerduty:PA")).rejects.toMatchObject({
      code: "ERR_ONCALL_PUSH_NOT_FAILED",
    });
  });

  test("a prune that deletes the row mid-retry is a NOT_FOUND refusal, not a raw error", async () => {
    await failedRow();
    const real = realRecords();
    const { runner, delivered } = makeRunner({
      records: {
        assembleNow: (id) => {
          scene.store.pruneOlderThan(Number.MAX_SAFE_INTEGER);
          return real.assembleNow(id);
        },
      },
    });
    await expect(runner.retry("pagerduty:PA")).rejects.toMatchObject({
      code: "ERR_ONCALL_PUSH_NOT_FOUND",
    });
    expect(delivered).toHaveLength(0);
  });

  test("a failing applyRetry whose row still exists rethrows the ORIGINAL error", async () => {
    await failedRow();
    class BrokenRetryStore extends PushStore {
      override applyRetry(
        ...a: Parameters<PushStore["applyRetry"]>
      ): ReturnType<PushStore["applyRetry"]> {
        void a;
        throw new Error("disk full on retry");
      }
    }
    const { runner } = makeRunner({ store: new BrokenRetryStore(scene.db) });
    await expect(runner.retry("pagerduty:PA")).rejects.toThrow("disk full on retry");
  });

  test("a retry that fails again, or whose incident is gone from the index, is stored but NOT delivered", async () => {
    await failedRow();
    const again = makeRunner({ records: failingRecords("still broken") });
    expect((await again.runner.retry("pagerduty:PA")).status).toBe("failed");
    expect(again.delivered).toHaveLength(0);
    scene.store.insert(
      "pagerduty:GONE",
      { status: "failed", sessionId: null, failureCode: "x" },
      T0,
    );
    const gone = makeRunner({
      records: { assembleNow: async () => ({ outcome: "missing" }) },
    });
    expect((await gone.runner.retry("pagerduty:GONE")).status).toBe("failed");
    expect(gone.delivered).toHaveLength(0);
  });

  test("a retried JSM, Sentry and data-quality push is DELIVERED (the PagerDuty-only lookup would have dropped it)", async () => {
    const jsm = writeJsmAlert(
      scene.db,
      { id: "J1", openedAtMs: T0, priority: "P1", tags: ["payments"] },
      resolver,
    );
    const sentry = writeSentryIssue(
      scene.db,
      { id: "S1", level: "fatal", firstSeenMs: T0 },
      resolver,
    );
    const mc = writeMonteCarloIncident(
      scene.db,
      { id: "M1", severity: "SEV-1", firstSeenMs: T0 },
      resolver,
    );
    for (const id of [jsm, sentry, mc]) {
      scene.store.insert(id, { status: "failed", sessionId: null, failureCode: "x" }, T0);
    }
    onCallNow();
    const { runner, delivered } = makeRunner({ config: RETRY_WIDE });
    for (const id of [jsm, sentry, mc]) {
      expect((await runner.retry(id)).status).toBe("ok");
    }
    expect(delivered.map((d) => d.incident.id).sort()).toEqual([jsm, mc, sentry].sort());
    expect(delivered.find((d) => d.incident.id === jsm)?.incident).toMatchObject({
      severity: "P1",
      pagerdutyServiceId: null,
    });
  });
});

describe("retry of a non-PagerDuty record needs the same proof as its first push", () => {
  function failedJsm(over: { priority?: string; tags?: string[]; status?: string } = {}): string {
    const id = writeJsmAlert(
      scene.db,
      {
        id: "J9",
        openedAtMs: T0,
        priority: over.priority ?? "P1",
        tags: over.tags ?? ["payments"],
        ...(over.status === undefined ? {} : { status: over.status }),
      },
      resolver,
    );
    scene.store.insert(id, { status: "failed", sessionId: null, failureCode: "x" }, T0);
    return id;
  }

  test("proven (opted in, severity, open, bound, owner on call on fresh data): delivered", async () => {
    const id = failedJsm();
    onCallNow();
    const { runner, delivered } = makeRunner({ config: RETRY_WIDE });
    const out = await runner.retry(id);
    expect(out.status).toBe("ok");
    expect(out.notDelivered).toBeUndefined();
    expect(delivered.map((d) => d.incident.id)).toEqual([id]);
  });

  const cases: ReadonlyArray<{
    name: string;
    arrange: (id: string) => void;
    config?: typeof RETRY_WIDE;
    reason: string;
    tags?: string[];
    status?: string;
  }> = [
    {
      name: "the owner is not on call",
      arrange: () => onCallNow({ isMe: false }),
      reason: "you are not on call for this service now",
    },
    {
      name: "there is no on-call data",
      arrange: () => {},
      reason: "there is no on-call data for its service",
    },
    {
      name: "the on-call data is stale",
      arrange: () => onCallNow({ fetchedAtMs: T0 - 2 * HOUR }),
      reason: "the on-call data for its service is stale",
    },
    {
      name: "the source is no longer opted in",
      arrange: () => onCallNow(),
      config: { ...DEFAULT_ONCALL_PUSH_CONFIG, sources: ["pagerduty"] } as typeof RETRY_WIDE,
      reason: "its source is no longer opted in under [oncall.push] sources",
    },
    {
      name: "the incident is closed",
      arrange: () => onCallNow(),
      status: "closed",
      reason: "the incident is no longer open",
    },
    {
      name: "the service is unbound",
      arrange: () => onCallNow(),
      tags: ["no-such-service"],
      reason: "it is not bound to a service",
    },
  ];

  for (const c of cases) {
    test(`${c.name}: the brief is re-assembled and stored, nothing is delivered, the reason is returned`, async () => {
      const id = failedJsm({
        ...(c.tags === undefined ? {} : { tags: c.tags }),
        ...(c.status === undefined ? {} : { status: c.status }),
      });
      await realRecords().assembleNow(id);
      c.arrange(id);
      const { runner, delivered } = makeRunner({ config: c.config ?? RETRY_WIDE });
      const out = await runner.retry(id);
      expect(out.status).toBe("ok");
      expect(scene.store.get(id)?.status).toBe("ok");
      expect(delivered).toHaveLength(0);
      expect(out.notDelivered).toBe(c.reason);
    });
  }

  test("a severity that left the push set is not delivered either", async () => {
    const id = failedJsm({ priority: "P3" });
    onCallNow();
    const { runner, delivered } = makeRunner({ config: RETRY_WIDE });
    const out = await runner.retry(id);
    expect(delivered).toHaveLength(0);
    expect(out.notDelivered).toBe("its severity is no longer in the push set");
  });

  test("PagerDuty retry is unchanged: delivered with no on-call proof and no sources check", async () => {
    scene.store.insert("pagerduty:PA", { status: "failed", sessionId: null, failureCode: "x" }, T0);
    const { runner, delivered } = makeRunner({
      config: { ...DEFAULT_ONCALL_PUSH_CONFIG, sources: ["jira"] },
    });
    const out = await runner.retry("pagerduty:PA");
    expect(out.notDelivered).toBeUndefined();
    expect(delivered.map((d) => d.incident.id)).toEqual(["pagerduty:PA"]);
  });
});
