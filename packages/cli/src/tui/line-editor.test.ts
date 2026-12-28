import { describe, expect, test } from "bun:test";

import { type Editor, type EditorAction, editorReducer, emptyEditor } from "./line-editor.ts";

function run(...actions: (EditorAction | string)[]): Editor {
  return actions.reduce<Editor>(
    (e, a) =>
      editorReducer(
        e,
        typeof a === "string" ? ({ type: "insert", text: a } satisfies EditorAction) : a,
      ),
    emptyEditor,
  );
}

const left: EditorAction = { type: "left" };
const backspace: EditorAction = { type: "backspace" };

describe("editorReducer", () => {
  test("Backspace removes a whole emoji and a letter with its combining mark", () => {
    expect(run("a👩‍👩‍👧", backspace).text).toBe("a");
    expect(run("xé", backspace).text).toBe("x");
    expect(run(backspace).text).toBe("");
  });

  test("Left, Right and Delete move and remove by whole characters", () => {
    expect(run("a😀b", left, left).cursor).toBe(1);
    expect(run("a😀b", left, left, { type: "right" }).cursor).toBe(3);
    expect(run("a😀b", left, left, { type: "delete" })).toEqual({ text: "ab", cursor: 1 });
    expect(run("a", { type: "right" }, { type: "delete" })).toEqual({ text: "a", cursor: 1 });
  });

  test("the cursor goes after a character that an edit joined", () => {
    const [c, u, s] = ["\u{1F1E8}", "\u{1F1FA}", "\u{1F1F8}"];
    const joined = run(`${u}${s}`, { type: "home" }, c);
    expect(joined).toEqual({ text: `${c}${u}${s}`, cursor: 4 });
    expect(run(`${c} ${u}`, left, backspace)).toEqual({ text: `${c}${u}`, cursor: 4 });
    expect(run("e", { type: "home" }, "\u0301")).toEqual({ text: "\u0301e", cursor: 1 });
  });

  test("inserts at the cursor", () => {
    expect(run("ac", left, "b")).toEqual({ text: "abc", cursor: 2 });
  });

  test("Home, End and Ctrl+U work on the cursor's line", () => {
    const two = "one\ntwo";
    expect(run(two, { type: "home" }).cursor).toBe(4);
    expect(run(two, { type: "home" }, left, { type: "home" }).cursor).toBe(0);
    expect(run(two, { type: "home" }, left, { type: "end" }).cursor).toBe(3);
    expect(run(two, { type: "kill-line" }).text).toBe("one\n");
  });

  test("Ctrl+W removes the word before the cursor", () => {
    expect(run("say hello  ", { type: "kill-word" }).text).toBe("say ");
    expect(run("say", { type: "kill-word" }).text).toBe("");
  });

  test("set replaces the text and puts the cursor at its end", () => {
    expect(run("abc", { type: "set", text: "xy" })).toEqual({ text: "xy", cursor: 2 });
  });
});
