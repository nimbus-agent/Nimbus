import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Keyboard } from "./keyboard.ts";
import { readHistory } from "./query-history.ts";
import { FakeClock } from "./testing/fake-clock.ts";
import { waitFor } from "./testing/wait-for.ts";
import { createTuiStore } from "./tui-store.ts";
import type { RunControl, ScreenShot } from "./use-run-control.ts";

let dir: string;
let historyPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-tui-keys-"));
  historyPath = join(dir, "history.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const R1 = { requestId: "r1", prompt: "Merge?", label: "github.pr.merge" };
const R2 = { requestId: "r2", prompt: "Post?", label: "slack.message.post" };

/** A keyboard over a real store; the control only writes down what it is told. */
function setup() {
  const store = createTuiStore();
  const clock = new FakeClock();
  const told: string[] = [];
  const shots: ScreenShot[] = [];
  const control: RunControl = {
    hint: "none",
    submit: (query) => {
      told.push(`submit ${query}`);
      return true;
    },
    command: (name) => told.push(`command ${name}`),
    ctrlC: () => told.push("ctrl-c"),
    escape: (shot) => {
      shots.push(shot);
      told.push(`escape ${shot.front ?? "-"}`);
    },
    otherKey: () => undefined,
    answer: (request, approved) => {
      told.push(`${approved ? "approve" : "reject"} ${request.requestId}`);
      store.dispatch({
        type: "hitl-answered",
        requestId: request.requestId,
        approved,
        at: clock.now(),
      });
    },
    leave: () => undefined,
  };
  const keys = new Keyboard({
    store,
    clock,
    historyPath,
    control: () => control,
    changed: () => undefined,
  });
  const ask = (request: typeof R1): void => {
    store.dispatch({ type: "hitl-requested", request, at: clock.now() });
  };
  const type = (text: string): void => {
    keys.data(text);
  };
  return { store, clock, keys, told, shots, ask, type };
}

const running = (store: ReturnType<typeof setup>["store"]): void => {
  store.dispatch({ type: "submit", query: "q", at: 0 });
};

describe("editing", () => {
  test("types, moves the cursor, removes whole emoji and sends the trimmed text", () => {
    const { keys, type, told } = setup();
    type("  hllo😀");
    type("\x7f");
    type("\x1b[D\x1b[D\x1b[D");
    type("e");
    expect(keys.editor.text).toBe("  hello");
    type("\x01\x1b[3~\x1b[F!\r");
    expect(told).toEqual(["submit hello!"]);
    expect(keys.editor.text).toBe("");
  });

  test("Enter on an empty or blank box sends nothing", () => {
    const { type, told } = setup();
    type("\r");
    type("   \n");
    expect(told).toEqual([]);
  });

  test("an accepted question goes to the history file", async () => {
    writeFileSync(historyPath, JSON.stringify({ entries: ["old"] }));
    const { type } = setup();
    type("new\r");
    let saved: string[] = [];
    await waitFor(() => {
      void readHistory(historyPath).then((h) => {
        saved = h;
      });
      return saved.length === 2;
    });
    expect(saved).toEqual(["old", "new"]);
  });

  test("Up and Down walk the history, and lines from the file are cleaned", async () => {
    const dirty = `three${String.fromCharCode(0x1b)}[2J`;
    writeFileSync(historyPath, JSON.stringify({ entries: ["one", "two", dirty] }));
    const { keys, type } = setup();
    type("\x1b[A");
    expect(keys.editor.text).toBe("");
    await keys.loadHistory();
    const seen = ["\x1b[A", "\x1b[A", "\x1b[A", "\x1b[A", "\x1b[B", "\x1b[B", "\x1b[B"].map((k) => {
      type(k);
      return keys.editor.text;
    });
    expect(seen).toEqual(["three[2J", "two", "one", "one", "two", "three[2J", ""]);
    type("\x1b[B");
    expect(keys.editor.text).toBe("");
  });

  test("a paste keeps its line breaks, is cleaned, and never sends", () => {
    const { keys, type, told } = setup();
    type("\x1b[200~a\r\nb\rc\x03\x1b]\x1b[201~");
    expect(keys.editor.text).toBe("a\nb\nc]");
    expect(told).toEqual([]);
  });

  test("a paste whose end never comes is over after two seconds without bytes", () => {
    const { keys, type, told, clock } = setup();
    type("\x1b[200~lost\x03");
    clock.advance(1_999);
    expect(keys.editor.text).toBe("");
    clock.advance(1);
    expect(keys.editor.text).toBe("lost");
    type("\x03");
    expect(told).toEqual(["ctrl-c"]);
  });

  test("while an answer runs Enter keeps the text and says why", () => {
    const { store, keys, type, told } = setup();
    running(store);
    type("next\r");
    expect(told).toEqual([]);
    expect(keys.editor.text).toBe("next");
    expect(keys.notice).toBe("wait");
    type("!");
    expect(keys.notice).toBeNull();
  });

  test("while the gateway is gone typing works and Enter keeps the text", () => {
    const { store, keys, type, told } = setup();
    store.dispatch({ type: "disconnect" });
    type("kept\r");
    expect(told).toEqual([]);
    expect(keys.editor.text).toBe("kept");
    expect(keys.notice).toBe("gone");
  });
});

describe("Esc", () => {
  test("is acted on only after 50 ms without further bytes", () => {
    const { type, told, clock } = setup();
    type("\x1b");
    clock.advance(49);
    expect(told).toEqual([]);
    clock.advance(1);
    expect(told).toEqual(["escape -"]);
  });

  test("an arrow key cut after its Esc is not an Esc", () => {
    const { type, told, clock } = setup();
    type("\x1b");
    type("[A");
    clock.advance(100);
    expect(told).toEqual([]);
  });

  test("means what was on screen when it was pressed", () => {
    const { store, type, shots, clock, ask } = setup();
    running(store);
    type("\x1b");
    ask(R1);
    clock.advance(50);
    expect(shots).toEqual([{ front: undefined, runId: 1 }]);
  });
});

describe("the approval keys", () => {
  test("a key in the first second does not approve, and the box says so", () => {
    const { type, told, clock, keys, ask } = setup();
    ask(R1);
    clock.advance(999);
    type("a");
    expect(told).toEqual([]);
    expect(keys.tooSoon).toBe("r1");
    clock.advance(500);
    type("a");
    expect(told).toEqual(["approve r1"]);
  });

  test("a key within 500 ms of another does not approve", () => {
    const { type, told, clock, ask } = setup();
    type("wor");
    ask(R1);
    clock.advance(1_000);
    type("d");
    clock.advance(499);
    type("a");
    expect(told).toEqual([]);
    clock.advance(500);
    type("a");
    expect(told).toEqual(["approve r1"]);
  });

  test("r and Enter on Reject answer at once; d and q do nothing", () => {
    const { type, told, ask } = setup();
    ask(R1);
    type("d");
    type("q");
    expect(told).toEqual([]);
    type("r");
    ask(R2);
    type("\r");
    expect(told).toEqual(["reject r1", "reject r2"]);
  });

  test("Up after the first second, then Enter, approves at once; Up before it counts as a key", () => {
    const { type, told, clock, ask } = setup();
    ask(R1);
    clock.advance(1_000);
    type("\x1b[A");
    type("\r");
    expect(told).toEqual(["approve r1"]);
    ask(R2);
    clock.advance(900);
    type("\x1b[A");
    clock.advance(200);
    type("\r");
    expect(told).toEqual(["approve r1"]);
  });

  test("a paste and a chunk with more than one key never approve", () => {
    const { type, told, clock, ask, keys } = setup();
    ask(R1);
    clock.advance(2_000);
    type("\x1b[200~a\x1b[201~");
    expect(keys.editor.text).toBe("a");
    for (const chunk of ["a\r", "aa", "a\x1b"]) {
      clock.advance(2_000);
      type(chunk);
    }
    expect(told.filter((t) => t.startsWith("approve"))).toEqual([]);
  });

  test("two keys in one chunk answer no request the chunk did not arrive on", () => {
    const { type, told, clock, ask } = setup();
    ask(R1);
    ask(R2);
    clock.advance(2_000);
    type("aa");
    type("\x1b[A\r\r");
    expect(told).toEqual([]);
    type("rr");
    expect(told).toEqual(["reject r1"]);
  });

  test("the second request gets its own second, and the half-typed question stays", () => {
    const { type, told, clock, ask, keys } = setup();
    type("half a ques");
    ask(R1);
    ask(R2);
    clock.advance(1_500);
    type("a");
    clock.advance(600);
    type("a");
    expect(told).toEqual(["approve r1"]);
    clock.advance(600);
    type("a");
    expect(told).toEqual(["approve r1", "approve r2"]);
    expect(keys.editor.text).toBe("half a ques");
  });

  test("an Esc that ends a chunk means the request the chunk arrived on", () => {
    const { type, shots, told, clock, ask } = setup();
    ask(R1);
    ask(R2);
    clock.advance(2_000);
    type("r\x1b");
    clock.advance(50);
    expect(told).toEqual(["reject r1", "escape r1"]);
    ask(R1);
    type("r\x1b\x1b");
    expect(shots.map((s) => s.front)).toEqual(["r1", "r2"]);
  });

  test("the rest of a stalled paste never approves, sends or rejects; Ctrl+C still works", () => {
    const { type, told, clock, ask, keys } = setup();
    ask(R1);
    clock.advance(2_000);
    type("\x1b[200~first ");
    clock.advance(2_000);
    expect(keys.latePaste).toBe(true);
    for (const chunk of ["a", "\r", "r", "\x1b"]) {
      clock.advance(1_000);
      type(chunk);
    }
    clock.advance(1_000);
    expect(told).toEqual([]);
    expect(keys.editor.text).toBe("first a\nr");
    type("[201~");
    expect(keys.latePaste).toBe(false);
    clock.advance(499);
    type("a");
    expect(told).toEqual([]);
    clock.advance(500);
    type("a");
    expect(told).toEqual(["approve r1"]);
  });

  test("a line break in the rest of a stalled paste does not send it", () => {
    const { type, told, clock, keys } = setup();
    type("\x1b[200~question");
    clock.advance(2_000);
    type("\r");
    expect(told).toEqual([]);
    type("\x03");
    expect(told).toEqual(["ctrl-c"]);
    type("\r");
    expect(told).toEqual(["ctrl-c", "submit question"]);
    expect(keys.latePaste).toBe(false);
  });

  test("an open paste survives the box", () => {
    const { type, told, ask, keys } = setup();
    type("\x1b[200~first ");
    ask(R1);
    type("a second\x1b[201~");
    expect(keys.editor.text).toBe("first a second");
    expect(told).toEqual([]);
  });
});

describe("commands", () => {
  test("a command line runs, empties the box and is not history", async () => {
    const { keys, type, told } = setup();
    type("  /help \r");
    expect(told).toEqual(["command help"]);
    expect(keys.editor.text).toBe("");
    type("question\r");
    const deadline = Date.now() + 2_000;
    while ((await readHistory(historyPath)).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await readHistory(historyPath)).toEqual(["question"]);
    await keys.loadHistory();
    type("\x1b[A");
    expect(keys.editor.text).toBe("question");
  });

  test("a path or a command with words after it is a question", () => {
    const { type, told } = setup();
    type("/etc/hosts\r");
    type("/help me\r");
    expect(told).toEqual(["submit /etc/hosts", "submit /help me"]);
  });

  test("an unknown command is not sent, and stays in the box", () => {
    const { keys, type, told } = setup();
    type("/nope\r");
    expect(told).toEqual([]);
    expect(keys.notice).toBe("unknown");
    expect(keys.editor.text).toBe("/nope");
  });

  test("Up and Down choose in the menu, Tab and Enter complete, Enter then runs", () => {
    const { keys, type, told } = setup();
    type("/");
    type("\x1b[B");
    type("\t");
    expect(keys.editor.text).toBe("/connectors");
    type("\x15/w\r");
    expect(keys.editor.text).toBe("/watchers");
    expect(told).toEqual([]);
    type("\r");
    expect(told).toEqual(["command watchers"]);
    type("/\x1b[A\r");
    expect(keys.editor.text).toBe("/exit");
  });

  test("while an answer runs only /exit runs", () => {
    const { keys, type, told, store } = setup();
    running(store);
    type("/help\r");
    expect(keys.notice).toBe("wait");
    expect(keys.editor.text).toBe("/help");
    type("\x15/exit\r");
    expect(told).toEqual(["command exit"]);
  });

  test("with the gateway gone, only the local commands run", () => {
    const { keys, type, told, store } = setup();
    store.dispatch({ type: "disconnect" });
    for (const name of ["connectors", "watchers", "standup"]) {
      type(`\x15/${name}\r`);
      expect(keys.notice).toBe("gone");
    }
    type("\x15/help\r/clear\r/exit\r");
    expect(told).toEqual(["command help", "command clear", "command exit"]);
  });
});
