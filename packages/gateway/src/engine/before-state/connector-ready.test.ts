import { describe, expect, test } from "bun:test";

import { CONNECTOR_START_WAIT_MS, waitForConnectors } from "./connector-ready.ts";

function fakeTimers() {
  const live = new Map<number, { fn: () => void; ms: number }>();
  let next = 0;
  return {
    live,
    set(fn: () => void, ms: number): unknown {
      next += 1;
      live.set(next, { fn, ms });
      return next;
    },
    clear(handle: unknown): void {
      live.delete(handle as number);
    },
  };
}

describe("waitForConnectors", () => {
  test("waits for the start and leaves no timer", async () => {
    const t = fakeTimers();
    let started: () => void = () => {};
    let done = false;
    const waiting = waitForConnectors(
      () =>
        new Promise<void>((resolve) => {
          started = resolve;
        }),
      t,
    ).then(() => {
      done = true;
    });
    await Bun.sleep(0);
    expect(done).toBe(false);
    started();
    await waiting;
    expect(t.live.size).toBe(0);
  });

  test("stops waiting for a start that hangs", async () => {
    const t = fakeTimers();
    const waiting = waitForConnectors(() => new Promise<void>(() => {}), t);
    const [timer] = t.live.values();
    expect(timer?.ms).toBe(CONNECTOR_START_WAIT_MS);
    timer?.fn();
    await waiting;
    expect(t.live.size).toBe(0);
  });

  test("a failed start is not thrown: the read that follows reports it", async () => {
    const t = fakeTimers();
    await waitForConnectors(() => Promise.reject(new Error("no")), t);
    await waitForConnectors(undefined, t);
    await waitForConnectors(() => undefined, t);
    expect(t.live.size).toBe(0);
  });
});
