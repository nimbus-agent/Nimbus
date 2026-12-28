import { describe, expect, test } from "bun:test";

import { feed, flush, initialParserState, type KeyEvent, type ParserState } from "./key-parser.ts";

function read(...chunks: string[]): { events: KeyEvent[]; state: ParserState } {
  let state = initialParserState;
  const events: KeyEvent[] = [];
  for (const chunk of chunks) {
    const parsed = feed(state, chunk);
    events.push(...parsed.events);
    state = parsed.state;
  }
  return { events, state };
}

const names = (...chunks: string[]): string[] =>
  read(...chunks).events.map((e) => (e.type === "key" ? e.key : `${e.type}:${e.text}`));

describe("feed", () => {
  test("characters, control keys and line breaks", () => {
    expect(names("a😀\r\n\x03\x01\x05\x15\x17\x7f\x08\t")).toEqual([
      "char:a",
      "char:😀",
      "enter",
      "enter",
      "ctrl-c",
      "ctrl-a",
      "ctrl-e",
      "ctrl-u",
      "ctrl-w",
      "backspace",
      "backspace",
      "other",
    ]);
  });

  test("arrows, home, end and delete in the forms terminals send", () => {
    expect(names("\x1b[A\x1b[B\x1bOC\x1b[D\x1b[H\x1b[F\x1b[1~\x1b[4~\x1b[3~\x1b[1;5C")).toEqual([
      "up",
      "down",
      "right",
      "left",
      "home",
      "end",
      "home",
      "end",
      "delete",
      "right",
    ]);
  });

  test("a paste, an arrow and an Esc cut at every position give the same result", () => {
    const input = "x\x1b[200~a\r\x03b\x1b[201~\x1b[A\x1b\x1b[Bz";
    const whole = names(input);
    expect(whole).toEqual(["char:x", "paste:a\r\x03b", "up", "escape", "down", "char:z"]);
    for (let i = 1; i < input.length; i++) {
      expect(names(input.slice(0, i), input.slice(i))).toEqual(whole);
    }
    expect(names(...input)).toEqual(whole);
  });

  test("a lone Esc waits for the next bytes", () => {
    expect(read("\x1b").events).toEqual([]);
    expect(names("\x1b", "\x03")).toEqual(["escape", "ctrl-c"]);
    expect(names("\x1bx")).toEqual(["other"]);
  });

  test("Ctrl+C inside a broken sequence is not swallowed", () => {
    expect(names("\x1b[", "\x03")).toEqual(["other", "ctrl-c"]);
    expect(names("\x1bO\x03")).toEqual(["other", "ctrl-c"]);
  });
});

describe("flush", () => {
  test("makes a lone Esc the Esc key and drops half a sequence", () => {
    expect(flush(read("\x1b").state).events).toEqual([{ type: "key", key: "escape" }]);
    expect(flush(read("\x1b[").state).events).toEqual([]);
  });

  test("gives up a paste whose end mark did not come, and keeps the part of the mark", () => {
    const open = read("\x1b[200~hello\r\x03\x1b[20").state;
    expect(flush(open)).toEqual({
      events: [{ type: "paste", text: "hello\r\x03" }],
      state: { pending: "\x1b[20", paste: null, late: true },
    });
    expect(flush(read("\x1b[200~").state).events).toEqual([]);
  });
});

describe("after a paste was given up", () => {
  const late = flush(read("\x1b[200~one").state).state;
  const after = (...chunks: string[]) => {
    let state = late;
    const events = chunks.flatMap((chunk) => {
      const parsed = feed(state, chunk);
      state = parsed.state;
      return parsed.events;
    });
    return { events, late: state.late };
  };

  test("everything up to the end mark is its text, cut at any position", () => {
    const input = "a\r\x1b\x03r\x1b[201~";
    for (let i = 0; i <= input.length; i++) {
      const { events, late: open } = after(input.slice(0, i), input.slice(i));
      expect(open).toBe(false);
      expect(events.every((e) => e.type === "paste")).toBe(true);
      expect(events.map((e) => (e.type === "paste" ? e.text : "")).join("")).toBe("a\r\x1b\x03r");
    }
    expect(after("b\x1b[201~x").events).toEqual([
      { type: "paste", text: "b" },
      { type: "char", text: "x" },
    ]);
  });

  test("Ctrl+C alone is the key and ends it; a new paste ends it too", () => {
    const ctrlC = { type: "key", key: "ctrl-c" } as const;
    expect(after("\x03")).toEqual({ events: [ctrlC], late: false });
    expect(after("\x03\x03")).toEqual({ events: [ctrlC, ctrlC], late: false });
    expect(after("\x1b[200~two\x1b[201~")).toEqual({
      events: [{ type: "paste", text: "two" }],
      late: false,
    });
  });
});
