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
  // Frames keyed by a monotonic id, as the browser's are, so a cancel removes only its own frame.
  let frames = new Map<number, () => void>();
  let nextId = 1;
  beforeEach(() => {
    frames = new Map();
    nextId = 1;
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Run the frames that are due now (one browser frame). */
  const step = () => {
    const due = [...frames.entries()];
    frames.clear();
    for (const [, cb] of due) cb();
  };

  it("tells the shell after the second frame, not the first", () => {
    reportPaint("dashboard");
    step();
    expect(invokeMock).not.toHaveBeenCalled();
    step();
    expect(invokeMock).toHaveBeenCalledWith("bench_paint", { kind: "dashboard" });
  });

  it("cancelled before the first frame, it schedules and sends nothing", () => {
    const cancel = reportPaint("hitl-popup");
    cancel();
    expect(frames.size).toBe(0);
    step();
    step();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("cancelled between the frames, it removes the second frame and sends nothing", () => {
    const cancel = reportPaint("hitl-popup");
    step();
    expect(frames.size).toBe(1);
    cancel();
    expect(frames.size).toBe(0);
    step();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("a refused call is caught, not left unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      invokeMock.mockRejectedValue(new Error("not benchmarking"));
      reportPaint("hitl-popup");
      step();
      step();
      await new Promise((r) => setTimeout(r, 0));
      expect(invokeMock).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
