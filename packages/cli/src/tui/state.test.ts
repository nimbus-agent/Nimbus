import { describe, expect, test } from "bun:test";

import type { TuiEntry } from "./entries.ts";
import { initialTuiState, type TuiAction, type TuiState, tuiReducer } from "./state.ts";
import { createTuiStore } from "./tui-store.ts";

function reduce(actions: readonly TuiAction[], from: TuiState = initialTuiState): TuiState {
  return actions.reduce((s, a) => tuiReducer(s, a), from);
}

const R1 = { requestId: "r1", prompt: "Merge PR 7?", label: "github.pr.merge" };
const R2 = { requestId: "r2", prompt: "Post to #x?", label: "slack.message.post" };

const ASK: TuiAction = { type: "submit", query: "q", at: 1_000 };
const STARTED: TuiAction = { type: "stream-started", runId: 1, streamId: "s1", at: 4_000 };
const RUNNING: readonly TuiAction[] = [ASK, STARTED];
const token = (text: string): TuiAction => ({ type: "stream-token", streamId: "s1", text });
const request = (r: typeof R1, at = 2_000): TuiAction => ({
  type: "hitl-requested",
  request: r,
  at,
});
const answered = (requestId: string, approved: boolean): TuiAction => ({
  type: "hitl-answered",
  requestId,
  approved,
  at: 3_000,
});
const DONE: TuiAction = { type: "stream-done", streamId: "s1", at: 15_000 };

/** The entries as one word each, so that an order reads at a glance. */
function printed(state: TuiState): string[] {
  return state.entries.map((e: TuiEntry) => {
    switch (e.kind) {
      case "header":
        return "header";
      case "prompt":
        return `prompt:${e.label}`;
      case "listing":
        return `listing:${e.lines.join("|")}`;
      default:
        return `${e.kind}:${e.text}`;
    }
  });
}

describe("asking", () => {
  test("Enter starts a run at once, under the header; the id makes it streaming", () => {
    const asked = reduce([ASK]);
    expect(asked.mode).toBe("submitting");
    expect(asked.runId).toBe(1);
    expect(printed(asked)).toEqual(["header", "query:q"]);
    const started = tuiReducer(asked, STARTED);
    expect(started.mode).toBe("streaming");
    expect(started.activeStreamId).toBe("s1");
  });

  test("the id of a run that was stopped changes nothing", () => {
    const stopped = reduce([ASK, { type: "cancel" }]);
    expect(tuiReducer(stopped, STARTED)).toBe(stopped);
    expect(stopped.runId).toBe(2);
  });

  test("what comes before the id is kept until it is here, and only for that id", () => {
    const other: TuiAction = { type: "stream-token", streamId: "s0", text: "old" };
    const early = reduce([ASK, other, token("one"), DONE]);
    expect(early.mode).toBe("submitting");
    expect(printed(early)).toEqual(["header", "query:q"]);
    const done = tuiReducer(early, STARTED);
    expect(printed(done).slice(2)).toEqual(["answer:one", "meta:14s"]);
    expect(done.mode).toBe("idle");
    expect(done.early).toEqual([]);
  });

  test("an error that comes before the id ends the run", () => {
    const failed = reduce([
      ASK,
      { type: "stream-error", streamId: "s1", error: "no model" },
      STARTED,
    ]);
    expect(printed(failed).at(-1)).toBe("error:no model");
    expect(failed.mode).toBe("idle");
  });

  test("a stop forgets what came early", () => {
    expect(reduce([ASK, token("one"), { type: "cancel" }]).early).toEqual([]);
  });

  test("complete blocks are printed, the rest stays live, and the end adds the time", () => {
    const live = reduce([...RUNNING, token("one\n\ntw"), token("o")]);
    expect(printed(live)).toEqual(["header", "query:q", "answer:one\n"]);
    expect(live.liveBuffer).toBe("two");
    const done = tuiReducer(live, DONE);
    expect(printed(done).slice(3)).toEqual(["answer:two", "meta:14s"]);
    expect(done.mode).toBe("idle");
    expect(done.liveBuffer).toBe("");
    expect(done.entries.filter((e) => e.kind === "answer" && e.first)).toHaveLength(1);
  });

  test("the model, its place and the seconds after an answer", () => {
    const done = reduce([
      ...RUNNING,
      { ...DONE, type: "stream-done", model: { name: "qwen3:14b", isLocal: true } },
    ] as TuiAction[]);
    expect(printed(done).at(-1)).toBe("meta:qwen3:14b · on this computer · 14s");
  });

  test("an error comes after the text, not instead of it", () => {
    const s = reduce([
      ...RUNNING,
      token("partial"),
      { type: "stream-error", streamId: "s1", error: "boom" },
    ]);
    expect(printed(s).slice(2)).toEqual(["answer:partial", "error:boom"]);
  });

  test("late events of another stream return the same state", () => {
    const s = reduce([...RUNNING, token("hello")]);
    for (const late of [
      { type: "stream-token", streamId: "old", text: "x" },
      { type: "stream-done", streamId: "old", at: 1 },
      { type: "stream-error", streamId: "old", error: "x" },
    ] as const) {
      expect(tuiReducer(s, late)).toBe(s);
    }
  });
});

describe("stopping", () => {
  test("a block, the tail and the line that says so are added in one step", () => {
    const s = reduce([...RUNNING, token("a\n\nb"), { type: "cancel" }]);
    expect(printed(s).slice(2)).toEqual(["answer:a\n", "answer:b", "error:(canceled by user)"]);
    expect(s.mode).toBe("idle");
    expect(s.activeStreamId).toBeNull();
  });

  test("open requests are refused in the same step, and only the first printed its prompt", () => {
    const s = reduce([...RUNNING, request(R1), request(R2), { type: "cancel" }]);
    expect(printed(s).slice(2)).toEqual([
      "prompt:github.pr.merge",
      "error:(canceled by user)",
      "outcome:✗ rejected github.pr.merge",
      "outcome:✗ rejected slack.message.post",
    ]);
    expect(s.hitlQueue).toEqual([]);
    expect(s.mode).toBe("idle");
  });

  test("with nothing running it prints nothing", () => {
    expect(printed(reduce([{ type: "cancel" }]))).toEqual([]);
  });

  test("a disconnect adds the text so far and ends the run; a stop then keeps the banner", () => {
    const gone = reduce([...RUNNING, token("half"), request(R1), { type: "disconnect" }]);
    expect(gone.mode).toBe("disconnected");
    expect(gone.hitlQueue).toEqual([]);
    expect(gone.runId).toBe(2);
    expect(printed(gone)).toContain("answer:half");
    const lost = "error:(stopped: the gateway disconnected before this was finished)";
    expect(printed(gone).at(-1)).toBe(lost);
    expect(printed(tuiReducer(gone, { type: "disconnect" }))).toEqual(printed(gone));
    expect(printed(reduce([{ type: "disconnect" }]))).toEqual([]);
    expect(tuiReducer(gone, { type: "cancel" }).mode).toBe("disconnected");
    expect(tuiReducer(gone, { type: "reconnect" }).mode).toBe("idle");
  });
});

describe("requests", () => {
  test("the text so far and the prompt are printed, Reject selected", () => {
    const s = reduce([...RUNNING, token("so far"), request(R1, 5_000)]);
    expect(printed(s).slice(2)).toEqual(["answer:so far", "prompt:github.pr.merge"]);
    expect(s.mode).toBe("awaiting-hitl");
    expect(s.hitlSelected).toBe("reject");
    expect(s.hitlShownAt).toBe(5_000);
  });

  test("the outcome stands above the next prompt, which gets its own choice and time", () => {
    const s = reduce([
      ...RUNNING,
      request(R1),
      request(R2),
      { type: "hitl-select", choice: "approve" },
      answered("r1", true),
    ]);
    expect(printed(s).slice(2)).toEqual([
      "prompt:github.pr.merge",
      "outcome:✓ approved github.pr.merge",
      "prompt:slack.message.post",
    ]);
    expect(s.hitlSelected).toBe("reject");
    expect(s.hitlShownAt).toBe(3_000);
    expect(tuiReducer(s, answered("r2", false)).mode).toBe("streaming");
  });

  test("an unknown request returns the same state", () => {
    const s = reduce([request(R1)]);
    expect(tuiReducer(s, answered("other", true))).toBe(s);
  });

  test("one that comes before the stream id keeps the keys, and the run stays under way", () => {
    const early = reduce([ASK, request(R1)]);
    expect(early.mode).toBe("awaiting-hitl");
    expect(tuiReducer(early, STARTED).mode).toBe("awaiting-hitl");
    expect(tuiReducer(early, answered("r1", false)).mode).toBe("submitting");
  });

  test("text that came before it, but has no id yet, is printed above its prompt", () => {
    const held = reduce([ASK, token("why"), request(R1, 100), request(R2, 200)]);
    expect(held.mode).toBe("awaiting-hitl");
    expect(printed(held).slice(2)).toEqual([]);
    // No key can approve what is not on the screen.
    expect(held.hitlShownAt).toBe(Number.POSITIVE_INFINITY);
    const shown = tuiReducer(held, STARTED);
    expect(printed(shown).slice(2)).toEqual(["answer:why", "prompt:github.pr.merge"]);
    expect(shown.hitlShownAt).toBe(4_000);
    expect(shown.promptHeld).toBe(false);
  });

  test("a word of a stopped answer does not hold back a request during a standup", () => {
    const standup: TuiAction = { type: "standup-start", at: 2_000 };
    const s = reduce([...RUNNING, { type: "cancel" }, standup, token("late"), request(R1, 3_000)]);
    expect(printed(s).at(-1)).toBe("prompt:github.pr.merge");
    expect(s.hitlShownAt).toBe(3_000);
  });

  test("a held request can still be rejected or stopped, and ends with the run", () => {
    const held = [ASK, token("why"), request(R1)];
    const rejected = reduce([...held, answered("r1", false)]);
    expect(rejected.promptHeld).toBe(false);
    expect(rejected.mode).toBe("submitting");
    const stopped = reduce([...held, { type: "cancel" }]);
    expect(printed(stopped)).toContain("outcome:✗ rejected github.pr.merge");
    expect(stopped.promptHeld).toBe(false);
    expect(printed(reduce([...held, DONE, STARTED])).join()).not.toContain("prompt:");
  });

  test.each([
    ["a closing fence", ["```py\nx\n``", "`\nafter\n\n"], [null, "```", null], ["after"]],
    ["an opening fence", ["see\n``", "`py\nx\n```\nafter\n\n"], [null, null, null], ["after"]],
    ["a fence with half its language", ["```p", "y\nx\n```\nafter\n\n"], [null, null], ["after"]],
  ] as const)("%s cut in two by a request is still one", (_name, [one, two], fences, last) => {
    const s = reduce([...RUNNING, token(one), request(R1), answered("r1", false), token(two)]);
    const answers = s.entries.filter((e) => e.kind === "answer");
    expect(answers.map((e) => e.openFence)).toEqual([...fences]);
    expect(answers.at(-1)?.text.trim()).toBe(last[0]);
    expect(s.openFence).toBeNull();
  });

  test("a half-written sentence is not held back: it can explain the request", () => {
    const s = reduce([...RUNNING, token("ok\nI will now merge"), request(R1)]);
    expect(printed(s).slice(2)).toEqual(["answer:ok\nI will now merge", "prompt:github.pr.merge"]);
  });

  test("inside an open code fence, both parts are code", () => {
    const s = reduce([...RUNNING, token("```py\na = 1\n"), request(R1), token("b\n```\n")]);
    const answers = s.entries.filter((e) => e.kind === "answer");
    expect(answers.map((e) => e.openFence)).toEqual([null, "```"]);
    expect(s.openFence).toBeNull();
  });

  test.each([DONE, { type: "stream-error", streamId: "s1", error: "boom" }] as const)(
    "$type takes an unanswered request with the run",
    (end) => {
      const s = reduce([...RUNNING, request(R1), end]);
      expect(s.hitlQueue).toEqual([]);
      expect(s.mode).toBe("idle");
    },
  );
});

describe("the header", () => {
  const info: TuiAction = { type: "header-info", version: "1.2.3" };
  const model: TuiAction = { type: "header-info", model: { name: "m", isLocal: true } };

  test("is added when both calls have settled", () => {
    expect(printed(reduce([info]))).toEqual([]);
    expect(reduce([info, model]).entries).toEqual([
      { kind: "header", version: "1.2.3", model: { name: "m", isLocal: true } },
    ]);
  });

  test("a name whose place is still asked for does not settle the call, and is not lost", () => {
    const named: TuiAction = {
      type: "header-info",
      model: { name: "m", isLocal: undefined },
      partial: true,
    };
    expect(printed(reduce([info, named]))).toEqual([]);
    expect(reduce([info, named, { type: "header-due" }]).entries).toEqual([
      { kind: "header", version: "1.2.3", model: { name: "m", isLocal: undefined } },
    ]);
    expect(reduce([info, named, model]).entries).toEqual([
      { kind: "header", version: "1.2.3", model: { name: "m", isLocal: true } },
    ]);
  });

  test("is added with what is known before the first entry, and never twice", () => {
    const s = reduce([info, { type: "note", text: "n" }, model, { type: "header-due" }]);
    expect(printed(s)).toEqual(["header", "error:n"]);
    expect(s.entries[0]).toEqual({ kind: "header", version: "1.2.3", model: undefined });
  });
});

describe("createTuiStore", () => {
  test("getState is current right after dispatch, and only a change is announced", () => {
    const store = createTuiStore();
    let told = 0;
    const off = store.subscribe(() => {
      told += 1;
    });
    store.dispatch(ASK);
    expect(store.getState().mode).toBe("submitting");
    store.dispatch({ type: "hitl-answered", requestId: "nobody", approved: true, at: 2_000 });
    expect(told).toBe(1);
    off();
    store.dispatch({ type: "cancel" });
    expect(told).toBe(1);
  });
});
