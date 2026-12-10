import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args: unknown) => invokeMock(cmd, args),
}));

import { reportPaint } from "../../src/lib/bench-paint";

/** Phase 9 slice 5c-2: a page reports its paint two animation frames after mounting. */
describe("reportPaint", () => {
  let frames: Array<() => void> = [];
  beforeEach(() => {
    frames = [];
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames[id - 1] = () => undefined;
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const step = () => {
    const next = frames.shift();
    next?.();
  };

  it("tells the shell after the second frame, not the first", () => {
    reportPaint("dashboard");
    step();
    expect(invokeMock).not.toHaveBeenCalled();
    step();
    expect(invokeMock).toHaveBeenCalledWith("bench_paint", { kind: "dashboard" });
  });

  it("a cancelled report (the page unmounted) sends nothing", () => {
    const cancel = reportPaint("hitl-popup");
    step();
    cancel();
    step();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("a refused call is ignored", async () => {
    invokeMock.mockRejectedValue(new Error("not benchmarking"));
    reportPaint("hitl-popup");
    step();
    step();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });
});
