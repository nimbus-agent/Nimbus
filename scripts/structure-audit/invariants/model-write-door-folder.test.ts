// Static rule D39(c) (invariant I53): the model's write door names no transport, in the door file or in
// the modules of its folder.
import { describe, expect, test } from "bun:test";
import type { FileEntry } from "./_shared.ts";
import { D39_DOOR, D39_DOOR_DIR } from "./extension-grants-eval.ts";
import { checkModelWriteDoor } from "./model-write-door-bound-writes.ts";

const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const door = file(D39_DOOR, 'const action = { origin: "model" };');
const rules = (other: FileEntry): string[] =>
  checkModelWriteDoor([door, other]).map((v) => `${v.rule} ${v.file}`);

describe("D39(c) covers the door's folder", () => {
  test("a transport named in a door module is reported", () => {
    const planted = `${D39_DOOR_DIR}planted.ts`;
    expect(rules(file(planted, "export const go = () => dispatcher.dispatch(action);"))).toEqual([
      `connector-write-door-names-transport ${planted}`,
    ]);
  });

  test("a door module with no transport needs no origin marker of its own", () => {
    expect(rules(file(`${D39_DOOR_DIR}text.ts`, "export const text = 'x';"))).toEqual([]);
  });
});
