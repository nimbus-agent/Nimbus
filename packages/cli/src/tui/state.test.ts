import { describe, expect, test } from "bun:test";

import { initialTuiState, type TuiAction, type TuiState, tuiReducer } from "./state.ts";

function reduce(actions: TuiAction[], from: TuiState = initialTuiState): TuiState {
  return actions.reduce((s, a) => tuiReducer(s, a), from);
}

const R1 = { requestId: "r1", prompt: "Merge PR 7?", label: "github.pr.merge" };
const R2 = { requestId: "r2", prompt: "Post to #x?", label: "slack.message.post" };

describe("tuiReducer", () => {
  test("initial state is idle", () => {
    expect(initialTuiState.mode).toBe("idle");
    expect(initialTuiState.activeStreamId).toBeNull();
    expect(initialTuiState.liveBuffer).toBe("");
    expect(initialTuiState.hitlQueue).toEqual([]);
  });

  test("submit transitions idle -> streaming", () => {
    const s = reduce([{ type: "submit", streamId: "s1", query: "hello" }]);
    expect(s.mode).toBe("streaming");
    expect(s.activeStreamId).toBe("s1");
    expect(s.liveBuffer).toBe("");
  });

  test("streamToken appends to live buffer while streaming", () => {
    const s = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "stream-token", streamId: "s1", text: "foo " },
      { type: "stream-token", streamId: "s1", text: "bar" },
    ]);
    expect(s.liveBuffer).toBe("foo bar");
  });

  test("streamToken for non-active streamId is ignored", () => {
    const s = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "stream-token", streamId: "stale", text: "ignored" },
    ]);
    expect(s.liveBuffer).toBe("");
  });

  test("streamDone returns to idle and clears active streamId", () => {
    const s = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "stream-token", streamId: "s1", text: "hi" },
      { type: "stream-done", streamId: "s1" },
    ]);
    expect(s.mode).toBe("idle");
    expect(s.activeStreamId).toBeNull();
  });

  test("streamError returns to idle and records the error text", () => {
    const s = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "stream-error", streamId: "s1", error: "boom" },
    ]);
    expect(s.mode).toBe("idle");
    expect(s.lastError).toBe("boom");
  });

  test("disconnect from any state transitions to disconnected", () => {
    const fromStreaming = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "disconnect" },
    ]);
    expect(fromStreaming.mode).toBe("disconnected");
    expect(fromStreaming.activeStreamId).toBeNull();
  });

  test("reconnect from disconnected returns to idle", () => {
    const s = reduce([{ type: "disconnect" }, { type: "reconnect" }]);
    expect(s.mode).toBe("idle");
  });

  test("cancel during streaming flips to idle without erasing live buffer", () => {
    const s = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "stream-token", streamId: "s1", text: "partial " },
      { type: "cancel" },
    ]);
    expect(s.mode).toBe("idle");
    expect(s.activeStreamId).toBeNull();
    expect(s.liveBuffer).toContain("partial");
  });

  test("cancel keeps an open approval on screen until it is answered", () => {
    const request = { requestId: "r1", prompt: "Send it?", label: "x.send" };
    const s = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "hitl-requested", request },
      { type: "cancel" },
    ]);
    expect(s.mode).toBe("awaiting-hitl");
    expect(s.hitlQueue).toEqual([request]);
    expect(s.activeStreamId).toBeNull();
  });

  test("flush-live clears the live buffer (used after ResultStream moves to <Static>)", () => {
    const s = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "stream-token", streamId: "s1", text: "hi" },
      { type: "stream-done", streamId: "s1" },
      { type: "flush-live" },
    ]);
    expect(s.liveBuffer).toBe("");
  });

  test("stream-done for non-active streamId is ignored (returns same state reference)", () => {
    const before = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "stream-token", streamId: "s1", text: "hello" },
    ]);
    const after = tuiReducer(before, { type: "stream-done", streamId: "stale" });
    // same reference = no state change
    expect(after).toBe(before);
    expect(after.mode).toBe("streaming");
    expect(after.activeStreamId).toBe("s1");
    expect(after.liveBuffer).toBe("hello");
  });

  test("stream-error for non-active streamId is ignored (returns same state reference)", () => {
    const before = reduce([{ type: "submit", streamId: "s1", query: "q" }]);
    const after = tuiReducer(before, { type: "stream-error", streamId: "stale", error: "oops" });
    expect(after).toBe(before);
    expect(after.mode).toBe("streaming");
    expect(after.lastError).toBeNull();
  });

  test("submit clears a previous lastError", () => {
    const withError = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "stream-error", streamId: "s1", error: "previous error" },
    ]);
    expect(withError.lastError).toBe("previous error");

    const s = tuiReducer(withError, { type: "submit", streamId: "s2", query: "retry" });
    expect(s.mode).toBe("streaming");
    expect(s.activeStreamId).toBe("s2");
    expect(s.lastError).toBeNull();
  });

  test("hitl-requested while streaming shows the request and keeps the stream", () => {
    const s = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "hitl-requested", request: R1 },
    ]);
    expect(s.mode).toBe("awaiting-hitl");
    expect(s.activeStreamId).toBe("s1");
    expect(s.hitlQueue).toEqual([R1]);
  });

  test("answering one of two requests leaves the other waiting; answering both resumes the stream", () => {
    const one = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "hitl-requested", request: R1 },
      { type: "hitl-requested", request: R2 },
      { type: "hitl-answered", requestId: "r1" },
    ]);
    expect(one.mode).toBe("awaiting-hitl");
    expect(one.hitlQueue).toEqual([R2]);
    const none = tuiReducer(one, { type: "hitl-answered", requestId: "r2" });
    expect(none.mode).toBe("streaming");
    expect(none.hitlQueue).toEqual([]);
  });

  test("hitl-answered for an unknown request returns the same state reference", () => {
    const before = reduce([{ type: "hitl-requested", request: R1 }]);
    expect(tuiReducer(before, { type: "hitl-answered", requestId: "other" })).toBe(before);
  });

  test("hitl-answered with no active stream returns to idle", () => {
    const s = reduce([
      { type: "hitl-requested", request: R1 },
      { type: "hitl-answered", requestId: "r1" },
    ]);
    expect(s.mode).toBe("idle");
  });

  test("a request that arrives before submit keeps the keys on the banner", () => {
    const s = reduce([
      { type: "hitl-requested", request: R1 },
      { type: "submit", streamId: "s1", query: "q" },
    ]);
    expect(s.mode).toBe("awaiting-hitl");
    expect(s.activeStreamId).toBe("s1");
  });

  test.each([
    { type: "stream-done", streamId: "s1" },
    { type: "stream-error", streamId: "s1", error: "boom" },
    { type: "disconnect" },
  ] as const)("$type clears an unanswered request", (end) => {
    const s = reduce([
      { type: "submit", streamId: "s1", query: "q" },
      { type: "hitl-requested", request: R1 },
      end,
    ]);
    expect(s.hitlQueue).toEqual([]);
    expect(s.mode).toBe(end.type === "disconnect" ? "disconnected" : "idle");
  });
});
