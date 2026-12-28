import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { deleteWatcher } from "../automation/watcher-store.ts";
import { seedEpicWithServices } from "../premortem/cohort.test-helpers.ts";
import { emitPremortemBrief, runPremortem } from "./premortem.ts";
import {
  BILLING_MAP,
  ctx,
  ctxMapped,
  DAY_MS,
  makeDb,
  NOW,
  seedChildlessEpic,
} from "./testing/premortem.test-helpers.ts";

describe("runPremortem", () => {
  // `nimbus pre-mortem <ref> --repropose` (Task 5): `input.repropose` must reach
  // `clearProposalTombstones(ctx.db, epic.itemId)` BEFORE `proposeWatchers` runs, so a
  // deliberately-deleted watcher comes back `created` instead of staying `suppressed`.
  // `watcher-proposals.test.ts` already proves `clearProposalTombstones` itself works;
  // this proves `runPremortem` actually WIRES `input.repropose` to it.
  describe("--repropose", () => {
    function seedComparableEpic(db: Database, key: string): void {
      seedEpicWithServices(db, {
        key,
        services: ["acme/billing-api"],
        resolvedAtMs: NOW - 10 * DAY_MS,
        createdAtMs: NOW - 20 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-REPROPOSE-0",
        services: ["acme/billing-api"],
        resolvedAtMs: NOW - 30 * DAY_MS,
        createdAtMs: NOW - 60 * DAY_MS,
      });
    }

    test("without --repropose, a deleted watcher stays suppressed", async () => {
      const db = makeDb();
      seedComparableEpic(db, "PROJ-REPRO-1");
      const first = await runPremortem({ epicRef: "PROJ-REPRO-1" }, ctxMapped(db, BILLING_MAP));
      const watcherId = first.watchers[0]?.watcherId as string;
      expect(first.watchers[0]?.state).toBe("created");
      deleteWatcher(db, watcherId);

      const second = await runPremortem({ epicRef: "PROJ-REPRO-1" }, ctxMapped(db, BILLING_MAP));
      expect(second.watchers[0]?.state).toBe("suppressed");
      expect(second.watchers[0]?.watcherId).toBe(watcherId);
    });

    test("with --repropose, a deleted watcher is re-created fresh (paused)", async () => {
      const db = makeDb();
      seedComparableEpic(db, "PROJ-REPRO-2");
      const first = await runPremortem({ epicRef: "PROJ-REPRO-2" }, ctxMapped(db, BILLING_MAP));
      const watcherId = first.watchers[0]?.watcherId as string;
      deleteWatcher(db, watcherId);
      // Confirm the tombstone is really in place before repropose clears it.
      const suppressed = await runPremortem(
        { epicRef: "PROJ-REPRO-2" },
        ctxMapped(db, BILLING_MAP),
      );
      expect(suppressed.watchers[0]?.state).toBe("suppressed");

      const reproposed = await runPremortem(
        { epicRef: "PROJ-REPRO-2", repropose: true },
        ctxMapped(db, BILLING_MAP),
      );
      expect(reproposed.watchers[0]?.state).toBe("created");
      expect(reproposed.watchers[0]?.watcherId).toBe(watcherId);
    });

    test("--repropose on an epic with NO prior tombstone is a harmless no-op (still created)", async () => {
      const db = makeDb();
      seedComparableEpic(db, "PROJ-REPRO-3");
      const brief = await runPremortem(
        { epicRef: "PROJ-REPRO-3", repropose: true },
        ctxMapped(db, BILLING_MAP),
      );
      expect(brief.watchers[0]?.state).toBe("created");
    });
  });

  describe("watcher proposals are a function of the TARGET's services, not the cohort", () => {
    test("an epic with NO comparable cohort still gets its watcher proposed", async () => {
      // The proposal used to sit inside the `cohort.members.length > 0` branch, so a
      // first-of-its-kind epic — the one whose risks are least knowable from history — silently
      // got nothing, while the docs promised one watcher per affected service unconditionally.
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-NOCOHORT",
        services: ["acme/billing-api"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-NOCOHORT" }, ctxMapped(db, BILLING_MAP));

      expect(brief.cohort.members).toHaveLength(0);
      expect(brief.watchers).toHaveLength(2);
      expect(brief.watchers[0]?.state).toBe("created");
    });

    test("--repropose works on an epic with no comparable cohort", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-NOCOHORT-2",
        services: ["acme/billing-api"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      const first = await runPremortem({ epicRef: "PROJ-NOCOHORT-2" }, ctxMapped(db, BILLING_MAP));
      deleteWatcher(db, first.watchers[0]?.watcherId as string);
      const suppressed = await runPremortem(
        { epicRef: "PROJ-NOCOHORT-2" },
        ctxMapped(db, BILLING_MAP),
      );
      expect(suppressed.watchers[0]?.state).toBe("suppressed");

      const reproposed = await runPremortem(
        { epicRef: "PROJ-NOCOHORT-2", repropose: true },
        ctxMapped(db, BILLING_MAP),
      );
      expect(reproposed.watchers[0]?.state).toBe("created");
    });

    test("no watcher for a repo with no configured service mapping, and the gap names why", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-UNMAPPED",
        services: ["acme/billing-api", "acme/unmapped"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-UNMAPPED" }, ctxMapped(db, BILLING_MAP));

      expect(brief.watchers.map((w) => w.service)).toEqual([
        "acme/billing-api",
        "acme/billing-api",
      ]);
      const gap = brief.gaps.find((g) => g.detail.includes("acme/unmapped"));
      expect(gap?.detail).toContain("no `[metrics.dora.<id>]` / `[ci.service.<id>]` block claims");
      // The real cause, not a repo-path fallback that writes a watcher which can never fire.
      expect(gap?.detail).not.toContain("no deployment-service mapping ... is configured at all");
    });

    test("with NO resolver at all, nothing is proposed and the gap says so", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-NORESOLVER",
        services: ["acme/billing-api"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-NORESOLVER" }, ctx(db));

      expect(brief.watchers).toEqual([]);
      const gap = brief.gaps.find((g) => g.detail.includes("acme/billing-api"));
      expect(gap?.detail).toContain("is configured at all");
    });
  });

  test("emitPremortemBrief routes through the configured runner for markdown synthesis", async () => {
    const db = makeDb();
    seedChildlessEpic(db, "PROJ-780", NOW - 2 * DAY_MS);
    const notifications: Array<{ method: string; params: unknown }> = [];
    const fakeRunner = {
      run: async () => ({
        ok: true as const,
        markdown: "# LLM-authored brief",
        model: "test-model",
        remote: false,
      }),
    };

    await emitPremortemBrief(
      { epicRef: "PROJ-780" },
      {
        db,
        notify: (method, params) => notifications.push({ method, params }),
        sessionId: "s3",
        runner: fakeRunner,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(notifications).toHaveLength(1);
    const params = notifications[0]?.params as { brief: string };
    expect(params.brief).toContain("no prose to rewrite");
  });

  test("emitPremortemBrief notifies premortem.briefReady with markdown and typed findings", async () => {
    const db = makeDb();
    seedChildlessEpic(db, "PROJ-800", NOW - 2 * DAY_MS);
    const notifications: Array<{ method: string; params: unknown }> = [];
    const { sessionId } = await emitPremortemBrief(
      { epicRef: "PROJ-800" },
      { db, notify: (method, params) => notifications.push({ method, params }), sessionId: "s2" },
    );
    expect(sessionId).toBe("s2");
    // The build runs fire-and-forget inside `emitBriefWithSynthesis`; give the microtask queue
    // a turn so the notification lands before asserting on it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.method).toBe("premortem.briefReady");
    const params = notifications[0]?.params as {
      sessionId: string;
      brief: string;
      findings: unknown;
    };
    expect(params.sessionId).toBe("s2");
    expect(typeof params.brief).toBe("string");
    expect((params.findings as { kind: string }).kind).toBe("premortem");
  });
});
