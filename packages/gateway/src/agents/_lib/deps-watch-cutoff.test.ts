/**
 * The briefing cutoff against the pass's per-batch stamps (Phase 12 slice 8 final review, I1): a briefing that runs
 * between two batch writes must not hide the later batch from the next briefing.
 */
import { describe, expect, test } from "bun:test";

import { createBriefingStore } from "../../briefing/briefing-store.ts";
import { itemPrimaryKey } from "../../index/item-store.ts";
import { bump, DAY, freshDb, incident, NOW, pr, service } from "./__fixtures__/deps-seed.ts";
import { lastOkBriefingFiredAt } from "./briefing-deps-section.ts";
import { runDepsWatchPass } from "./deps-watch.ts";
import { listAlertedOpenDepsPrs, readDepsWatchMarkers } from "./deps-watch-store.ts";

const id = (ext: string): string => itemPrimaryKey("github", ext);

describe("deps-watch: each batch is stamped when it is written", () => {
  test("a briefing fired between two batch writes still sees the later batch's alert next time", async () => {
    const db = freshDb();
    // A past lodash bump followed by an incident: an open major lodash bump then scores above 0.6.
    service(db, "pay", ["github:acme/pay"]);
    pr(db, {
      id: "past",
      number: 7,
      state: "merged",
      mergedAt: NOW - 30 * DAY,
      bumps: [bump({ from: "4.17.19", to: "4.17.20" })],
    });
    incident(db, "pay", NOW - 29 * DAY);
    // 25 newer PRs fill the first batch; the risky PR is the oldest, so it lands in the second batch.
    for (let i = 0; i < 25; i++) {
      pr(db, {
        id: `n${String(i)}`,
        number: 100 + i,
        modifiedAt: NOW - i,
        bumps: [bump({ package: "left-pad", from: "1.0.0", to: "1.0.1" })],
      });
    }
    pr(db, {
      id: "risky",
      number: 42,
      modifiedAt: NOW - 1000,
      bumps: [bump({ from: "4.17.21", to: "5.0.0" })],
    });

    const store = createBriefingStore(db);
    const stamps: number[] = [];
    const clock = (): number => {
      const t = NOW + 1 + 2 * stamps.length;
      // Before the second batch is written, a briefing completes (fired between the two writes).
      if (stamps.length === 1) {
        store.insertRun({ firedAt: NOW + 2, firedBy: "schedule", status: "ok", headline: "h" });
      }
      stamps.push(t);
      return t;
    };
    const counts = await runDepsWatchPass(db, {
      threshold: 0.6,
      projectRepos: {},
      nowMs: NOW,
      clock,
    });
    expect(counts.evaluated).toBe(26);
    expect(stamps).toEqual([NOW + 1, NOW + 3]);
    expect(readDepsWatchMarkers(db, [id("risky")]).get(id("risky"))?.evaluatedAtMs).toBe(NOW + 3);
    expect(readDepsWatchMarkers(db, [id("n0")]).get(id("n0"))?.evaluatedAtMs).toBe(NOW + 1);

    // The next briefing's cutoff is the run fired between the writes; the later batch's alert is still listed.
    const cutoff = lastOkBriefingFiredAt(db, NOW + 10);
    expect(cutoff).toBe(NOW + 2);
    expect(listAlertedOpenDepsPrs(db, cutoff).map((p) => p.itemId)).toContain(id("risky"));
  });

  test("a marker stamped in the same millisecond as the briefing's fired_at is listed in the next briefing", async () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    pr(db, {
      id: "past",
      number: 7,
      state: "merged",
      mergedAt: NOW - 30 * DAY,
      bumps: [bump({ from: "4.17.19", to: "4.17.20" })],
    });
    incident(db, "pay", NOW - 29 * DAY);
    pr(db, { id: "risky", number: 42, bumps: [bump({ from: "4.17.21", to: "5.0.0" })] });

    const stamp = NOW + 5;
    await runDepsWatchPass(db, {
      threshold: 0.6,
      projectRepos: {},
      nowMs: NOW,
      clock: () => stamp,
    });
    // A briefing completes in the same millisecond the marker was stamped: the two cannot be ordered.
    createBriefingStore(db).insertRun({
      firedAt: stamp,
      firedBy: "schedule",
      status: "ok",
      headline: "h",
    });
    expect(readDepsWatchMarkers(db, [id("risky")]).get(id("risky"))?.evaluatedAtMs).toBe(stamp);

    const cutoff = lastOkBriefingFiredAt(db, stamp + 1000);
    expect(cutoff).toBe(stamp);
    expect(listAlertedOpenDepsPrs(db, cutoff).map((p) => p.itemId)).toContain(id("risky"));
  });

  test("without an injected clock, the stamp is the wall clock at write time, not the read time", async () => {
    const db = freshDb();
    pr(db, { id: "p" });
    const before = Date.now();
    await runDepsWatchPass(db, { threshold: 0.6, projectRepos: {}, nowMs: 1 });
    const stamp = readDepsWatchMarkers(db, [id("p")]).get(id("p"))?.evaluatedAtMs ?? 0;
    expect(stamp).toBeGreaterThanOrEqual(before);
  });
});
