import { describe, expect, test } from "bun:test";

import { createStartProbe, START_PROBE_NOT_RUN } from "./start-state.ts";

type Result = { failure: string | null; timedOut: boolean };

/** A probe whose real start is replaced: each run answers with the next queued result. */
function probeWith(results: Result[], over: Partial<Parameters<typeof createStartProbe>[0]> = {}) {
  const calls: { timeoutMs?: number }[] = [];
  const probe = createStartProbe({
    bwrapPath: "/usr/bin/bwrap",
    helperPath: "/opt/helper",
    helperAvailable: true,
    seccompPath: "/opt/filter",
    timeoutMs: undefined,
    run: (opts) => {
      calls.push("timeoutMs" in opts ? { timeoutMs: opts.timeoutMs ?? 0 } : {});
      return Promise.resolve(results.shift() ?? { failure: null, timedOut: false });
    },
    ...over,
  });
  return { probe, calls };
}

describe("createStartProbe", () => {
  test("says it has not run, then keeps a settled answer", async () => {
    const { probe, calls } = probeWith([{ failure: null, timedOut: false }]);
    expect(probe.failure()).toBe(START_PROBE_NOT_RUN);
    probe.reprobeAfterTimeout();
    expect(calls).toEqual([]);
    await probe.ensureRun();
    await probe.ensureRun();
    probe.reprobeAfterTimeout();
    expect(probe.failure()).toBeNull();
    expect(calls).toEqual([{}]);
  });

  test("a failed start is kept and worded, and the timeout is passed on", async () => {
    const { probe, calls } = probeWith([{ failure: "exit 2", timedOut: false }], { timeoutMs: 7 });
    await probe.ensureRun();
    await probe.ensureRun();
    expect(probe.failure()).toBe("the network forwarder cannot start here: exit 2");
    expect(calls).toEqual([{ timeoutMs: 7 }]);
  });

  test("a timeout is asked again, one run at a time", async () => {
    const { probe, calls } = probeWith([{ failure: "too slow", timedOut: true }]);
    await probe.ensureRun();
    expect(probe.failure()).toBe("the network forwarder cannot start here: too slow");
    probe.reprobeAfterTimeout();
    await probe.ensureRun();
    expect(calls).toHaveLength(2);
    expect(probe.failure()).toBeNull();
  });

  test("with no bwrap, no helper or no usable helper, nothing is run", async () => {
    for (const over of [{ bwrapPath: null }, { helperPath: null }, { helperAvailable: false }]) {
      const { probe, calls } = probeWith([], over);
      await probe.ensureRun();
      expect(calls).toEqual([]);
      expect(probe.failure()).toBe(START_PROBE_NOT_RUN);
    }
  });
});
