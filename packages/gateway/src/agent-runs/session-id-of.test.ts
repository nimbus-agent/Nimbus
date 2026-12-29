import { expect, test } from "bun:test";
import { sessionIdOf } from "./session-id-of.ts";

test("only a text with something in it is a session id", () => {
  expect(sessionIdOf({ sessionId: "s1" })).toBe("s1");
  for (const v of [null, undefined, "s1", {}, { sessionId: "" }, { sessionId: 1 }]) {
    expect(sessionIdOf(v)).toBeNull();
  }
});
