import { expect, test } from "bun:test";

import { DECIDE_INTERVAL_MS, startAlertDecisions } from "./alert-decision-timer.ts";

test("decides at the start and every 2 minutes until it is stopped", () => {
  let steps = 0;
  let cleared = false;
  let tick: (() => void) | undefined;
  let every = 0;
  const stop = startAlertDecisions(
    {
      decide: async () => {
        steps += 1;
      },
    },
    (fn, ms) => {
      tick = fn;
      every = ms;
      return () => {
        cleared = true;
      };
    },
  );
  expect([steps, every, DECIDE_INTERVAL_MS]).toEqual([1, 120_000, 120_000]);
  tick?.();
  expect(steps).toBe(2);
  stop();
  expect(cleared).toBe(true);
});

test("the real timer runs until it is stopped", async () => {
  let steps = 0;
  const engine = {
    decide: async () => {
      steps += 1;
    },
  };
  const stop = startAlertDecisions(engine, undefined, 5);
  while (steps < 3) await Bun.sleep(1);
  stop();
  const atStop = steps;
  await Bun.sleep(40);
  expect(steps).toBe(atStop);
});
