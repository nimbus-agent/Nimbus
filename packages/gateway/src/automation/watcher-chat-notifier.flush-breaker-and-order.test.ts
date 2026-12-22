import { describe, expect, test } from "bun:test";
import {
  counts,
  flushWarn,
  MIN,
  notice,
  type Rig,
  rig,
  SEC,
  UUID_A,
  UUID_B,
} from "./testing/watcher-chat-notifier.test-helpers.ts";
import { BREAKER_REASON, PRE_SETTLE_MAX_AGE_MS } from "./watcher-chat-notifier.ts";

describe("pre-settle hold and delivery state (the scenario table)", () => {
  test("S5d: ten failures open the global breaker once; every watcher is refused until the window slides", async () => {
    const r = rig({
      config: { maxPerHour: 10 },
      poster: async () => {
        throw new Error("down");
      },
    });
    r.n.settle(async () => 1);
    for (let i = 0; i < 10; i += 1) {
      r.setNow((i + 1) * SEC);
      r.n.notify(notice(UUID_A, 0));
      await r.n.whenIdle();
    }
    expect(r.warns.filter((w) => w.msg === BREAKER_REASON)).toHaveLength(1);
    expect(r.n.snapshot().breakerOpen).toBe(true);
    expect(r.n.snapshot().failures).toBe(10);
    const callsBefore = r.calls.length;
    const suppressedA = r.n.snapshot().suppressed[UUID_A] ?? 0;
    r.setNow(20 * SEC);
    r.n.notify(notice(UUID_A, 0));
    r.n.notify(notice(UUID_B, 0));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(callsBefore);
    const open = r.n.snapshot();
    expect(open.suppressed[UUID_A]).toBe(suppressedA + 1);
    expect(open.suppressed[UUID_B]).toBe(1);
    expect(open.hourly).toBe(0);
    expect(open.failures).toBe(10);
    expect(r.warns.filter((w) => w.msg === BREAKER_REASON)).toHaveLength(1);

    r.setPoster(async () => 1);
    r.setNow(1 * SEC + 60 * MIN + 1);
    r.n.notify(notice(UUID_B, 0));
    await r.n.whenIdle();
    const after = r.n.snapshot();
    expect(after.failures).toBe(9);
    expect(after.breakerOpen).toBe(false);
    expect(r.calls[r.calls.length - 1]?.text).toContain("1 earlier fire(s) not posted.");
    expect(after.suppressed[UUID_B] ?? 0).toBe(0);
    expect(after.hourly).toBe(1);
    expect(after.suppressed[UUID_A]).toBe(suppressedA + 1);
  });

  test("S5e: a flush chain stops attempting once the breaker opens (driven by real failures)", async () => {
    const tick = (): Promise<void> => new Promise((res) => setTimeout(res, 0));
    const pending: Array<{ text: string; rej: (e: unknown) => void }> = [];
    const r = rig({
      config: { maxPerHour: 3 },
      poster: (text) =>
        new Promise<number>((_res, rej) => {
          pending.push({ text, rej });
        }),
    });
    r.setNow(1 * SEC);
    for (const id of ["w1", "w2"]) r.n.notify(notice(id, 0));
    r.setNow(2 * SEC);
    r.n.settle(async () => 1);
    expect(counts(flushWarn(r))).toEqual([2, 2, 0, 0, 0]);
    await tick();
    expect(pending).toHaveLength(1); // the chain is posting w1; w2 waits behind it
    // two live fires fail while w1 is still in flight: three real failures in all
    r.n.notify(notice("x1", 0));
    await tick();
    expect(pending).toHaveLength(2);
    pending[1]?.rej(new Error("down"));
    await tick();
    r.n.notify(notice("x2", 0));
    await tick();
    expect(pending).toHaveLength(3);
    pending[2]?.rej(new Error("down"));
    await tick();
    expect(r.n.snapshot().failures).toBe(2);
    pending[0]?.rej(new Error("down"));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(3); // w1, x1, x2: w2 was never attempted
    const s = r.n.snapshot();
    expect(s.failures).toBe(3);
    expect(s.breakerOpen).toBe(true);
    expect(s.hourly).toBe(0);
    expect(s.inflight).toEqual([]);
    expect(s.suppressed["w2"]).toBe(1);
    expect(r.warns.filter((w) => w.msg === BREAKER_REASON)).toHaveLength(1);
  });

  describe("a queued flush notice is accounted at its own delivery start", () => {
    const tick = (): Promise<void> => new Promise((res) => setTimeout(res, 0));
    function slowFirst(): {
      r: Rig;
      pending: Array<(n: number) => void>;
    } {
      const pending: Array<(n: number) => void> = [];
      const r = rig({
        poster: () =>
          new Promise<number>((res) => {
            pending.push(res);
          }),
      });
      r.setNow(2 * MIN);
      for (const id of [UUID_A, UUID_B]) r.n.notify(notice(id, 0));
      r.n.settle(async () => 1);
      return { r, pending };
    }

    test("the second notice records its own start time, so its interval counts from there", async () => {
      const { r, pending } = slowFirst();
      await tick();
      expect(pending).toHaveLength(1); // the first is posting; the second waits behind it
      r.setNow(6 * MIN); // the first post took four minutes
      pending[0]?.(1);
      await tick();
      expect(pending).toHaveLength(2);
      r.setNow(6 * MIN + 30 * SEC);
      pending[1]?.(1);
      await r.n.whenIdle();
      const s = r.n.snapshot();
      expect(s.lastPostedAt[UUID_A]).toBe(2 * MIN);
      expect(s.lastPostedAt[UUID_B]).toBe(6 * MIN);
      expect(s.hourly).toBe(2);
    });

    test("a notice that went stale while it waited is dropped: no post, no slot, counted", async () => {
      const { r, pending } = slowFirst();
      await tick();
      r.setNow(2 * MIN + PRE_SETTLE_MAX_AGE_MS + 1); // one millisecond past the limit
      pending[0]?.(1);
      await r.n.whenIdle();
      expect(pending).toHaveLength(1);
      expect(r.calls).toHaveLength(1);
      const s = r.n.snapshot();
      expect(s.suppressed[UUID_B]).toBe(1);
      expect(s.hourly).toBe(1);
      expect(s.inflight).toEqual([]);
      expect(s.lastPostedAt[UUID_B]).toBeUndefined();
    });
  });

  test("S6: a live fire after a full hourly cap is suppressed", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `w${String(i + 1)}`);
    const r = rig({ config: { maxPerHour: 10 } });
    ids.forEach((id, i) => {
      r.setNow(i * SEC);
      r.n.notify(notice(id, 0));
    });
    r.setNow(70 * SEC);
    r.n.settle(async () => 1);
    await r.n.whenIdle();
    r.setNow(10 * MIN);
    r.n.notify(notice("w11", 0));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(10);
    expect(r.n.snapshot().suppressed["w11"]).toBe(2);
  });

  test("S7: a watcher named like a listed id rides no opt-in", async () => {
    const r = rig({ config: { watchers: [UUID_A] } });
    r.setNow(0);
    r.n.notify(notice(UUID_A, 0));
    r.n.notify(notice(UUID_B, 0, { name: UUID_A }));
    const held = r.n.snapshot();
    expect(Object.keys(held.held)).toEqual([UUID_A]);
    r.setNow(10 * SEC);
    r.n.settle(async () => 1);
    r.n.notify(notice(UUID_B, 0, { name: UUID_A }));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.text).toContain(`(${UUID_A})`);
    expect(r.calls[0]?.text).not.toContain(UUID_B);
    const s = r.n.snapshot();
    expect(s.suppressed[UUID_B]).toBeUndefined();
    expect(s.lastPostedAt[UUID_B]).toBeUndefined();
    expect(counts(flushWarn(r))).toEqual([1, 1, 0, 0, 0]);
  });

  test("the flush order is by lastHeldAt, not insertion order", async () => {
    const r = rig();
    r.setNow(0);
    r.n.notify(notice("wa", 0));
    r.setNow(1 * SEC);
    r.n.notify(notice("wb", 0));
    r.setNow(2 * SEC);
    r.n.notify(notice("wa", 0));
    r.setNow(3 * SEC);
    r.n.settle(async () => 1);
    await r.n.whenIdle();
    expect(r.calls.map((c) => /\((w[ab])\)/.exec(c.text)?.[1])).toEqual(["wb", "wa"]);
  });

  test("a second settle throws, and the step-3 warn carries numbers", () => {
    const r = rig();
    r.n.notify(notice(UUID_A, 0));
    r.n.settle(undefined);
    expect(() => r.n.settle(undefined)).toThrow();
    const c = r.warns[0]?.counts ?? {};
    for (const v of Object.values(c)) expect(typeof v).toBe("number");
    expect(c["held"]).toBe(1);
    expect(c["heldCapDropped"]).toBe(0);
  });
});
