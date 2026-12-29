import { expect, test } from "bun:test";
import { startIntervalTimer } from "./interval-timer.ts";

test("it repeats until it is cleared", async () => {
  let ticks = 0;
  await new Promise<void>((done) => {
    const timer = startIntervalTimer(() => {
      ticks += 1;
      if (ticks === 2) {
        timer.clear();
        setTimeout(done, 20);
      }
    }, 1);
  });
  expect(ticks).toBe(2);
});
