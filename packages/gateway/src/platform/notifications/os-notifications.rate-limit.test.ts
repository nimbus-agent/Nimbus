import { describe, expect, test } from "bun:test";
import {
  createOsNotifications,
  NotificationRateLimitedError,
  RATE_LIMIT_MAX,
  RATE_LIMIT_SUMMARY_BODY,
  RATE_LIMIT_WINDOW_MS,
  rateLimitSummaryTitle,
} from "./os-notifications.ts";
import {
  BODY_SENTINEL,
  fakeBackend,
  fakeClock,
  ON,
  recordingLogger,
} from "./testing/os-notifications.test-helpers.ts";
import { NotificationSendError } from "./types.ts";

/** Let fire-and-forget promise chains settle. */
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("rate limit", () => {
  function setup() {
    const clock = fakeClock();
    const fb = fakeBackend();
    const svc = createOsNotifications({
      backend: fb.backend,
      config: ON,
      logger: recordingLogger().logger,
      now: clock.now,
      setTimer: clock.setTimer,
    });
    return { clock, svc, ...fb };
  }

  test(`at most ${RATE_LIMIT_MAX} per rolling window; excess dropped, counted, summarised once`, async () => {
    const { clock, svc, sent } = setup();
    for (let i = 0; i < RATE_LIMIT_MAX; i += 1) {
      await svc.show(`t${i}`, "b");
      clock.advance(1000);
    }
    const e1 = await svc.show("over1", BODY_SENTINEL).catch((e: unknown) => e);
    const e2 = await svc.show("over2", BODY_SENTINEL).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(NotificationRateLimitedError);
    expect(e2).toBeInstanceOf(NotificationRateLimitedError);
    expect(sent).toHaveLength(RATE_LIMIT_MAX);
    expect(svc.status().rateLimitedTotal).toBe(2);

    // ONE timer, armed for when the oldest toast leaves the window.
    expect(clock.live()).toHaveLength(1);
    clock.advance(RATE_LIMIT_WINDOW_MS - 5000); // oldest was at +0s, now at +60s: still inside
    clock.fireDue();
    await flush();
    expect(sent).toHaveLength(RATE_LIMIT_MAX);
    clock.advance(1); // the oldest has now left the window
    clock.fireDue();
    await flush();
    expect(sent.at(-1)).toEqual({ title: rateLimitSummaryTitle(2), body: RATE_LIMIT_SUMMARY_BODY });
    expect(sent).toHaveLength(RATE_LIMIT_MAX + 1);
    expect(JSON.stringify(sent)).not.toContain(BODY_SENTINEL);
    expect(clock.live()).toHaveLength(0);
    // Nothing more pending: a later free window sends no second summary.
    clock.advance(RATE_LIMIT_WINDOW_MS * 2);
    clock.fireDue();
    await flush();
    expect(sent).toHaveLength(RATE_LIMIT_MAX + 1);
  });

  test("an urgent toast (the approval hop) is never dropped by the limit, but takes a slot", async () => {
    const { clock, svc, sent } = setup();
    for (let i = 0; i < RATE_LIMIT_MAX; i += 1) await svc.show(`t${i}`, "b");
    clock.advance(RATE_LIMIT_WINDOW_MS / 2);
    await svc.show("approval", "b", { urgent: true });
    expect(sent.at(-1)?.title).toBe("approval");
    expect(svc.status().rateLimitedTotal).toBe(0);
    // It occupied a slot: once the first five leave the window it is still inside it, so only
    // RATE_LIMIT_MAX - 1 ordinary toasts fit.
    clock.advance(RATE_LIMIT_WINDOW_MS / 2 + 1);
    for (let i = 0; i < RATE_LIMIT_MAX - 1; i += 1) await svc.show(`u${i}`, "b");
    const over = await svc.show("over", "b").catch((e: unknown) => e);
    expect(over).toBeInstanceOf(NotificationRateLimitedError);
  });

  test("the window is rolling, not fixed", async () => {
    const { clock, svc, sent } = setup();
    for (let i = 0; i < RATE_LIMIT_MAX; i += 1) await svc.show(`t${i}`, "b");
    clock.advance(RATE_LIMIT_WINDOW_MS - 1);
    await expect(svc.show("still-full", "b")).rejects.toBeInstanceOf(NotificationRateLimitedError);
    clock.advance(1);
    // The window has room again: the pending summary goes first, then this toast.
    await svc.show("fits", "b");
    expect(sent.slice(-2).map((s) => s.title)).toEqual([rateLimitSummaryTitle(1), "fits"]);
  });

  test("a burst that beats the timer: summary first, it counts against the window, timer cancelled", async () => {
    const { clock, svc, sent } = setup();
    for (let i = 0; i < RATE_LIMIT_MAX; i += 1) await svc.show(`t${i}`, "b");
    await svc.show("drop", "b").catch(() => {});
    clock.advance(RATE_LIMIT_WINDOW_MS + 1);
    // A burst arrives before the timer fires and fills the window again; the summary takes one slot.
    for (let i = 0; i < RATE_LIMIT_MAX; i += 1) await svc.show(`u${i}`, "b").catch(() => {});
    expect(sent.slice(RATE_LIMIT_MAX).map((s) => s.title)).toEqual([
      rateLimitSummaryTitle(1),
      "u0",
      "u1",
      "u2",
      "u3",
    ]);
    // u4 was dropped and armed a fresh timer; the old one was cancelled when the summary went out.
    expect(clock.live()).toHaveLength(1);
    expect(svc.status().rateLimitedTotal).toBe(2);
    clock.fireDue();
    await flush();
    expect(sent).toHaveLength(RATE_LIMIT_MAX * 2);
  });

  test("a failing summary send is logged and swallowed, never an unhandled rejection", async () => {
    const clock = fakeClock();
    let fail = false;
    const fb = fakeBackend({
      send: () => (fail ? Promise.reject(new NotificationSendError("boom")) : Promise.resolve()),
    });
    const { logger, lines } = recordingLogger();
    const svc = createOsNotifications({
      backend: fb.backend,
      config: ON,
      logger,
      now: clock.now,
      setTimer: clock.setTimer,
    });
    for (let i = 0; i < RATE_LIMIT_MAX + 1; i += 1) await svc.show(`t${i}`, "b").catch(() => {});
    fail = true;
    clock.advance(RATE_LIMIT_WINDOW_MS + 1);
    clock.fireDue(); // would surface as an unhandled rejection (test failure) if not caught
    await flush();
    expect(fb.sent.at(-1)?.title).toBe(rateLimitSummaryTitle(1));
    expect(lines.at(-1)?.obj).toMatchObject({
      event: "notification.failed",
      title: rateLimitSummaryTitle(1),
    });
  });

  test("the default (real, unref'd) timer is armed and cancelled by close()", async () => {
    const fb = fakeBackend();
    const svc = createOsNotifications({
      backend: fb.backend,
      config: ON,
      logger: recordingLogger().logger,
    });
    for (let i = 0; i < RATE_LIMIT_MAX + 1; i += 1) await svc.show(`t${i}`, "b").catch(() => {});
    expect(svc.status().rateLimitedTotal).toBe(1);
    svc.close();
    expect(fb.sent).toHaveLength(RATE_LIMIT_MAX);
  });

  test("close() cancels the pending summary timer", async () => {
    const { clock, svc, sent } = setup();
    for (let i = 0; i < RATE_LIMIT_MAX + 1; i += 1) await svc.show(`t${i}`, "b").catch(() => {});
    expect(clock.live()).toHaveLength(1);
    svc.close();
    svc.close();
    expect(clock.live()).toHaveLength(0);
    expect(sent).toHaveLength(RATE_LIMIT_MAX);
  });
});
