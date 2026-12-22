import { describe, expect, test } from "bun:test";
import {
  counts,
  flushWarn,
  MIN,
  notice,
  rig,
  SEC,
  UUID_A,
} from "./testing/watcher-chat-notifier.test-helpers.ts";
import {
  NO_CHANNELS_REASON,
  NOT_RUNNING_REASON,
  PRE_SETTLE_MAX_AGE_MS,
} from "./watcher-chat-notifier.ts";

describe("pre-settle hold and delivery state (the scenario table)", () => {
  test("S1: three fires before settle post once, with the earlier count and the delayed marker", async () => {
    const r = rig();
    for (const t of [0, 60 * SEC, 120 * SEC]) {
      r.setNow(t);
      r.n.notify(notice(UUID_A, t));
    }
    expect(r.n.snapshot().held[UUID_A]).toEqual({
      fires: 3,
      firstHeldAt: 0,
      lastHeldAt: 120 * SEC,
    });
    r.setNow(130 * SEC);
    r.n.settle(async () => 1);
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.text).toContain("2 earlier fire(s) not posted.");
    expect(r.calls[0]?.text).toContain("(delayed: gateway was starting)");
    const s = r.n.snapshot();
    expect(s.suppressed[UUID_A] ?? 0).toBe(0);
    expect(s.lastPostedAt[UUID_A]).toBe(130 * SEC);
    expect([s.hourly, s.failures, s.inflight.length]).toEqual([1, 0, 0]);
    expect(counts(flushWarn(r))).toEqual([1, 1, 0, 0, 0]);
  });

  test("S1b: staleness uses the newest fire", async () => {
    const r = rig();
    r.setNow(0);
    r.n.notify(notice(UUID_A, 0));
    r.setNow(290 * SEC);
    r.n.notify(notice(UUID_A, 0));
    expect(r.n.snapshot().held[UUID_A]?.fires).toBe(2);
    r.setNow(301 * SEC);
    r.n.settle(async () => 1);
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.text).toContain("1 earlier fire(s) not posted.");
    expect(r.n.snapshot().suppressed[UUID_A] ?? 0).toBe(0);
    expect(counts(flushWarn(r))).toEqual([1, 1, 0, 0, 0]);
  });

  test("S2: sixty watchers, a hold cap of 50 and an hourly cap of 10", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `w${String(i + 1)}`);
    const r = rig({ config: { maxPerHour: 10 } });
    ids.forEach((id, i) => {
      r.setNow(i * SEC);
      r.n.notify(notice(id, 0));
    });
    const before = r.n.snapshot();
    expect(Object.keys(before.held)).toHaveLength(50);
    expect(before.droppedAtHoldCap).toBe(10);
    for (const id of ids.slice(50)) expect(before.suppressed[id]).toBe(1);
    r.setNow(70 * SEC);
    r.n.settle(async () => 1);
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(10);
    ids.slice(0, 10).forEach((id, i) => {
      expect(r.calls[i]?.text).toContain(`(${id})`);
      expect(r.calls[i]?.text).toContain("(delayed: gateway was starting)");
      expect(r.calls[i]?.text).not.toContain("earlier fire");
    });
    const s = r.n.snapshot();
    for (const id of ids.slice(10)) expect(s.suppressed[id]).toBe(1);
    for (const id of ids.slice(0, 10)) expect(s.suppressed[id] ?? 0).toBe(0);
    expect(s.hourly).toBe(10);
    expect(counts(flushWarn(r))).toEqual([50, 10, 0, 40, 10]);
  });

  test("S3: a notice older than five minutes at settle is stale", async () => {
    const r = rig();
    r.setNow(0);
    r.n.notify(notice(UUID_A, 0));
    r.setNow(6 * MIN);
    r.n.settle(async () => 1);
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(0);
    const s = r.n.snapshot();
    expect(s.suppressed[UUID_A]).toBe(1);
    expect(s.lastPostedAt[UUID_A]).toBeUndefined();
    expect(s.hourly).toBe(0);
    expect(counts(flushWarn(r))).toEqual([1, 0, 1, 0, 0]);
  });

  test("S3b: a live fire after a stale flush carries the earlier count and is not delayed", async () => {
    const r = rig();
    r.setNow(0);
    r.n.notify(notice(UUID_A, 0));
    r.setNow(6 * MIN);
    r.n.settle(async () => 1);
    r.setNow(7 * MIN);
    r.n.notify(notice(UUID_A, 0));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.text).toContain("1 earlier fire(s) not posted.");
    expect(r.calls[0]?.text).not.toContain("delayed");
    const s = r.n.snapshot();
    expect(s.suppressed[UUID_A] ?? 0).toBe(0);
    expect(s.lastPostedAt[UUID_A]).toBe(7 * MIN);
    expect(s.hourly).toBe(1);
  });

  test("S3c: exactly five minutes is fresh, one millisecond more is stale", async () => {
    const fresh = rig();
    fresh.setNow(0);
    fresh.n.notify(notice(UUID_A, 0));
    fresh.setNow(PRE_SETTLE_MAX_AGE_MS);
    fresh.n.settle(async () => 1);
    await fresh.n.whenIdle();
    expect(fresh.calls).toHaveLength(1);
    expect(counts(flushWarn(fresh))).toEqual([1, 1, 0, 0, 0]);

    const stale = rig();
    stale.setNow(0);
    stale.n.notify(notice(UUID_A, 0));
    stale.setNow(PRE_SETTLE_MAX_AGE_MS + 1);
    stale.n.settle(async () => 1);
    await stale.n.whenIdle();
    expect(stale.calls).toHaveLength(0);
    expect(counts(flushWarn(stale))).toEqual([1, 0, 1, 0, 0]);
  });

  test("S4: settle(undefined) posts nothing, counts the fires, and logs the reason once", async () => {
    const r = rig();
    for (const t of [0, 1 * SEC, 2 * SEC]) {
      r.setNow(t);
      r.n.notify(notice(UUID_A, 0));
    }
    r.n.settle(undefined);
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(0);
    expect(r.n.snapshot().suppressed[UUID_A]).toBe(3);
    expect(r.warns).toHaveLength(1);
    expect(r.warns[0]?.msg).toBe(NOT_RUNNING_REASON);
    expect(counts(flushWarn(r))).toEqual([1, 0, 0, 0, 0]);
    r.n.notify(notice(UUID_A, 0));
    expect(r.warns).toHaveLength(1);
    expect(r.calls).toHaveLength(0);
  });

  test("S5: a rejecting poster at flush restores the count, takes no slot and calls onFailure once", async () => {
    const r = rig({
      poster: async () => {
        throw new Error("boom");
      },
    });
    for (const t of [0, 60 * SEC, 120 * SEC]) {
      r.setNow(t);
      r.n.notify(notice(UUID_A, 0));
    }
    r.setNow(130 * SEC);
    r.n.settle(async () => 1);
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(1);
    const s = r.n.snapshot();
    expect(s.suppressed[UUID_A]).toBe(3);
    expect(s.lastPostedAt[UUID_A]).toBeUndefined();
    expect([s.hourly, s.failures, s.inflight.length]).toEqual([0, 1, 0]);
    expect(r.failures).toHaveLength(1);
    expect(String((r.failures[0] as Error).message)).not.toContain("Nimbus watcher");
    expect(counts(flushWarn(r))).toEqual([1, 1, 0, 0, 0]);
  });

  test("S5b: a live retry after a failed flush posts at once with the full earlier count", async () => {
    const r = rig({
      poster: async () => {
        throw new Error("boom");
      },
    });
    for (const t of [0, 60 * SEC, 120 * SEC]) {
      r.setNow(t);
      r.n.notify(notice(UUID_A, 0));
    }
    r.setNow(130 * SEC);
    r.n.settle(async () => 1);
    await r.n.whenIdle();
    r.setPoster(async () => 1);
    r.setNow(140 * SEC);
    r.n.notify(notice(UUID_A, 0));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]?.text).toContain("3 earlier fire(s) not posted.");
    expect(r.calls[1]?.text).not.toContain("delayed");
    const s = r.n.snapshot();
    expect(s.suppressed[UUID_A] ?? 0).toBe(0);
    expect(s.lastPostedAt[UUID_A]).toBe(140 * SEC);
    expect([s.hourly, s.failures]).toEqual([1, 1]);
  });

  test("S5c: a live post that resolves 0 is a failure and logs the no-channels reason once", async () => {
    const r = rig({ poster: async () => 0 });
    r.n.settle(async () => 1);
    r.setNow(1 * MIN);
    r.n.notify(notice(UUID_A, 0));
    await r.n.whenIdle();
    r.n.notify(notice(UUID_A, 0));
    await r.n.whenIdle();
    const s = r.n.snapshot();
    expect(s.lastPostedAt[UUID_A]).toBeUndefined();
    expect([s.hourly, s.failures]).toEqual([0, 2]);
    expect(s.suppressed[UUID_A]).toBe(2);
    expect(r.warns.filter((w) => w.msg === NO_CHANNELS_REASON)).toHaveLength(1);
    expect(r.failures).toHaveLength(0);
  });

  test("S5c: a live rejection after one channel posted is a failure for state purposes", async () => {
    const r = rig({
      poster: async () => {
        throw new Error("second channel failed");
      },
    });
    r.n.settle(async () => 1);
    r.setNow(1 * MIN);
    r.n.notify(notice(UUID_A, 0));
    await r.n.whenIdle();
    const s = r.n.snapshot();
    expect(s.lastPostedAt[UUID_A]).toBeUndefined();
    expect([s.hourly, s.failures]).toEqual([0, 1]);
    expect(s.suppressed[UUID_A]).toBe(1);
    expect(r.failures).toHaveLength(1);
  });
});
