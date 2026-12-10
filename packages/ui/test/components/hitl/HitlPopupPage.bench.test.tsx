import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

const consentRespond = vi.fn();
vi.mock("../../../src/ipc/client", () => ({
  createIpcClient: () => ({ consentRespond }),
}));

const storeState: {
  pending: Array<{ requestId: string; prompt: string; receivedAtMs: number; actionType?: string }>;
  resolve: (id: string, ok: boolean) => void;
} = { pending: [], resolve: vi.fn() };
vi.mock("../../../src/store", () => ({
  useNimbusStore: (sel: (s: typeof storeState) => unknown) => sel(storeState),
}));

import { HitlPopupPage } from "../../../src/components/hitl/HitlPopupPage";
import { BENCH_REQUEST_ID } from "../../../src/lib/bench-paint";

/** Phase 9 slice 5c-2: the S5 benchmark's synthetic request in the popup. */
describe("HitlPopupPage — the benchmark's synthetic request", () => {
  let frames: Array<() => void> = [];
  beforeEach(() => {
    frames = [];
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    consentRespond.mockReset();
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
  });
  afterEach(() => vi.unstubAllGlobals());

  const flushFrames = () => {
    while (frames.length > 0) frames.shift()?.();
  };

  it("reports its paint once it is the request on screen, and an answer never reaches a gateway", () => {
    storeState.pending = [
      {
        requestId: BENCH_REQUEST_ID,
        prompt: "Benchmark",
        receivedAtMs: 1,
        actionType: "bench.sample",
      },
    ];
    render(<HitlPopupPage />);
    flushFrames();
    expect(invoke).toHaveBeenCalledWith("bench_paint", { kind: "hitl-popup" });
    fireEvent.click(screen.getByRole("button", { name: /approve/i }));
    expect(consentRespond).not.toHaveBeenCalled();
  });

  it("a real request reports nothing", () => {
    storeState.pending = [{ requestId: "r1", prompt: "Delete?", receivedAtMs: 1 }];
    render(<HitlPopupPage />);
    flushFrames();
    expect(invoke).not.toHaveBeenCalledWith("bench_paint", expect.anything());
  });
});

describe("HitlPopupPage — a real approval queued before the synthetic request", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      cb();
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("still shows and measures the synthetic request", () => {
    storeState.pending = [
      { requestId: "real-1", prompt: "Delete the branch?", receivedAtMs: 1 },
      { requestId: BENCH_REQUEST_ID, prompt: "Benchmark", receivedAtMs: 2 },
    ];
    render(<HitlPopupPage />);
    expect(invoke).toHaveBeenCalledWith("bench_paint", { kind: "hitl-popup" });
    expect(screen.queryByText("Delete the branch?")).toBeNull();
  });
});
