import { describe, expect, test } from "bun:test";
import { nearCommands, unknownCommandText } from "./unknown-command.ts";

const KNOWN = ["ask", "search", "status", "start", "stop", "connector", "config", "doctor", "init"];

describe("what an unknown command prints", () => {
  test("three short lines: the word, the nearest commands, where the list is", () => {
    expect(unknownCommandText("statsu", KNOWN)).toBe(
      [
        "Unknown command: statsu",
        "Did you mean: nimbus status?",
        "Run `nimbus help` for the list of commands.",
      ].join("\n"),
    );
  });

  test("a word near nothing gets no guess, and never the whole help", () => {
    const text = unknownCommandText("no-such-command", KNOWN);
    expect(text).toBe(
      "Unknown command: no-such-command\nRun `nimbus help` for the list of commands.",
    );
    expect(text.split("\n")).toHaveLength(2);
  });
});

describe("nearCommands", () => {
  test("a prefix comes first, then the nearest by edits, three at most", () => {
    expect(nearCommands("sta", KNOWN)).toEqual(["start", "status"]);
    expect(nearCommands("conector", KNOWN)).toEqual(["connector"]);
    expect(nearCommands("st", ["sta", "stb", "stc", "std"])).toEqual(["sta", "stb", "stc"]);
  });

  test("a short word must be one edit away, so it does not match half the list", () => {
    expect(nearCommands("abc", KNOWN)).toEqual([]);
    expect(nearCommands("xtpo", KNOWN)).toEqual([]);
    expect(nearCommands("sto", KNOWN)).toEqual(["stop"]);
  });

  test("two neighbouring letters swapped count as one slip", () => {
    expect(nearCommands("stpo", KNOWN)).toEqual(["stop"]);
    expect(nearCommands("inti", KNOWN)).toEqual(["init"]);
    expect(nearCommands("serach", KNOWN)).toEqual(["search"]);
  });

  test("case does not matter, and an empty word matches nothing", () => {
    expect(nearCommands("STATUS", KNOWN)).toEqual(["status"]);
    expect(nearCommands("", KNOWN)).toEqual([]);
  });
});
