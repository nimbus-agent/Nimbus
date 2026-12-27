import { describe, expect, test } from "bun:test";
import { connectorAnswer } from "./capture-act-steps.ts";

const answer = (text: string, extra: object = {}): object => ({
  content: [{ type: "text", text }],
  ...extra,
});

describe("connectorAnswer", () => {
  test("the answer comes out of its envelope", () => {
    expect(connectorAnswer(answer('{"id":"1"}'))).toEqual({ id: "1" });
  });

  test("an answer that cannot be read is handed on: the write is done", () => {
    const plain = answer("Created.");
    expect(connectorAnswer(plain)).toBe(plain);
    expect(connectorAnswer(null)).toBeNull();
  });

  test("an answer that reports an error is never a done write", () => {
    for (const bare of [
      answer("Tool not found", { isError: true }),
      { isError: true },
      { isError: true, url: "https://docs.example/err" },
      answer("", { isError: true }),
      answer('{"id":"1"}', { isError: true }),
    ]) {
      expect(() => connectorAnswer(bare)).toThrow(/^the connector reported an error$/);
    }
  });
});
