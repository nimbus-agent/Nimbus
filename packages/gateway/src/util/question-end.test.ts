import { describe, expect, test } from "bun:test";
import { armQuestionEnd, pointlessToAsk } from "./question-end.ts";

describe("a question to a person that nobody answers", () => {
  test("ends once when its time is over", async () => {
    let ended = 0;
    armQuestionEnd({ ms: 20 }, () => ended++);
    expect(ended).toBe(0);
    await Bun.sleep(80);
    expect(ended).toBe(1);
  });

  test("ends at once, and only once, when whoever asked is gone", async () => {
    const gone = new AbortController();
    let ended = 0;
    armQuestionEnd({ ms: 30, gone: gone.signal }, () => ended++);
    gone.abort();
    expect(ended).toBe(1);
    await Bun.sleep(80);
    expect(ended).toBe(1);
  });

  test("does not end any more once an answer called it off", async () => {
    const gone = new AbortController();
    let ended = 0;
    const answered = armQuestionEnd({ ms: 20, gone: gone.signal }, () => ended++);
    answered();
    gone.abort();
    await Bun.sleep(60);
    expect(ended).toBe(0);
  });

  test("is not worth asking with no time left or nobody there, and is otherwise", () => {
    const gone = new AbortController();
    expect(pointlessToAsk({ ms: 1, gone: gone.signal })).toBe(false);
    expect(pointlessToAsk({ ms: 1 })).toBe(false);
    expect(pointlessToAsk({ ms: 0 })).toBe(true);
    expect(pointlessToAsk({ ms: -5 })).toBe(true);
    gone.abort();
    expect(pointlessToAsk({ ms: 1000, gone: gone.signal })).toBe(true);
  });
});
