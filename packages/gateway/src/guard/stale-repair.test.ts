import { afterEach, expect, test } from "bun:test";

import { endGuardRebuild, tryBeginGuardRebuild } from "./guard-rebuild.ts";
import { requestGuardStaleRepair, setGuardStaleRepair } from "./stale-repair.ts";

/** Lets the repair timer (0 ms here: no earlier start) fire. */
const tick = (): Promise<void> => Bun.sleep(5);

/** A starter shaped like boot's: it starts only when it can take the single-flight flag, and holds it. */
function fakeStarter(): { starts: number; start: () => boolean } {
  const s = {
    starts: 0,
    start: (): boolean => {
      if (tryBeginGuardRebuild() === undefined) return false;
      s.starts++;
      return true;
    },
  };
  return s;
}

afterEach(() => {
  setGuardStaleRepair(undefined);
  endGuardRebuild();
});

test("a repair requested while another rebuild holds the flag runs when that rebuild releases it (N-2)", async () => {
  const s = fakeStarter();
  setGuardStaleRepair(s.start);
  // Another rebuild (boot's background run, or guard.rebuild) holds the flag.
  expect(tryBeginGuardRebuild()).toBeDefined();
  requestGuardStaleRepair();
  await tick();
  expect(s.starts).toBe(0);
  // It finishes: the dropped request is made again, and the interval did not count the start that never happened.
  endGuardRebuild();
  await tick();
  expect(s.starts).toBe(1);
});

test("with no request waiting, releasing the flag starts nothing", async () => {
  const s = fakeStarter();
  setGuardStaleRepair(s.start);
  expect(tryBeginGuardRebuild()).toBeDefined();
  endGuardRebuild();
  await tick();
  expect(s.starts).toBe(0);
});

test("a started repair counts against the interval: a second request waits", async () => {
  const s = fakeStarter();
  setGuardStaleRepair(s.start);
  requestGuardStaleRepair();
  await tick();
  expect(s.starts).toBe(1);
  endGuardRebuild();
  requestGuardStaleRepair();
  await tick();
  expect(s.starts).toBe(1);
});
