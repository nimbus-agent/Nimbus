import { describe, expect, test } from "bun:test";

import { LONG_REQUEST_MS, RunningRequests } from "./running-requests.ts";

describe("RunningRequests", () => {
  test("counts another connection's request only once it has run long enough", async () => {
    let now = 0;
    const running = new RunningRequests(() => now);
    const gate = Promise.withResolvers<string>();
    const work = running.track("a", "index.reembed", () => gate.promise);

    now = LONG_REQUEST_MS;
    expect(running.longRunning("b")).toBe(0);
    now += 1;
    expect(running.longRunning("b")).toBe(1);
    expect(running.longRunning("a")).toBe(0);

    gate.resolve("done");
    expect(await work).toBe("done");
    expect(running.longRunning("b")).toBe(0);
  });

  test("counts a workflow run from its start", async () => {
    const running = new RunningRequests(() => 0);
    const gate = Promise.withResolvers<void>();
    const work = running.track("a", "workflow.run", () => gate.promise);
    expect(running.longRunning("b")).toBe(1);
    gate.resolve();
    await work;
    expect(running.longRunning("b")).toBe(0);
  });

  test("a request that throws stops being counted", async () => {
    let now = 0;
    const running = new RunningRequests(() => now);
    await expect(
      running.track("a", "workflow.run", async () => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    now = LONG_REQUEST_MS * 5;
    expect(running.longRunning("b")).toBe(0);
  });

  test.each(["connector.sync", "agents.catchup", "workflow.resume", "fleet.runNow"])(
    "%s is not counted: it loses nothing, or is counted where it runs",
    async (method) => {
      let now = 0;
      const running = new RunningRequests(() => now);
      const gate = Promise.withResolvers<void>();
      const sync = running.track("a", method, () => gate.promise);
      now = LONG_REQUEST_MS * 5;
      expect(running.longRunning("b")).toBe(0);
      gate.resolve();
      await sync;
    },
  );
});
