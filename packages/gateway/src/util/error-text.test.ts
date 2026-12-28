import { describe, expect, test } from "bun:test";
import { errorText } from "./error-text.ts";

describe("errorText", () => {
  test("answers an error's own message, without its name or its cause", () => {
    expect(errorText(new Error("disk full"))).toBe("disk full");
    expect(errorText(new TypeError("no", { cause: new Error("why") }))).toBe("no");
    expect(errorText(new Error())).toBe("");
  });

  test("answers any other thrown value as text", () => {
    expect(errorText("plain")).toBe("plain");
    expect(errorText(7)).toBe("7");
    expect(errorText(undefined)).toBe("undefined");
    expect(errorText(null)).toBe("null");
    expect(errorText({ message: "not an Error" })).toBe("[object Object]");
  });
});
