import { describe, expect, test } from "bun:test";
import {
  DELEGATE_WINDOW_MAX_MS,
  PERSON_ANSWER_MS,
  PREFLIGHT_ANSWER_MS,
  questionWindowMs,
  TOOL_RUN_MS,
  WAY_BACK_MS,
} from "./question-window.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe("questionWindowMs - how long this gateway asks its own person", () => {
  test("an older gateway does not say how long it waits: the own window counts", () => {
    expect(questionWindowMs(30_000, undefined, WAY_BACK_MS)).toBe(30_000);
  });

  test("a colleague who waits long enough changes nothing", () => {
    expect(questionWindowMs(30_000, 10 * MINUTE, TOOL_RUN_MS + WAY_BACK_MS)).toBe(30_000);
  });

  test("a longer own window ends early enough for the work and the way back", () => {
    expect(questionWindowMs(60 * MINUTE, 10 * MINUTE, 65_000)).toBe(10 * MINUTE - 65_000);
  });

  test("no time left for a yes to be of use: zero, so the person is not asked", () => {
    expect(questionWindowMs(30_000, 5_000, 5_000)).toBe(0);
    expect(questionWindowMs(30_000, 1_000, 5_000)).toBe(0);
  });

  test("the colleague's number can only shorten, and one that is not believable counts as absent", () => {
    for (const waitMs of [null, "600000", Number.NaN, Infinity, 1.5, 0, -1, DAY + 1, {}, true]) {
      expect(questionWindowMs(30_000, waitMs, 5_000)).toBe(30_000);
    }
    expect(questionWindowMs(30_000, DAY, 5_000)).toBe(30_000);
  });
});

describe("the limits fit together", () => {
  test("a query or a tool leaves the colleague minutes to answer", () => {
    expect(questionWindowMs(DAY, PERSON_ANSWER_MS, TOOL_RUN_MS + WAY_BACK_MS)).toBeGreaterThan(
      8 * MINUTE,
    );
  });

  test("a preflight whose command may run for the longest time allowed still leaves minutes", () => {
    const longestCommandMs = 1_800_000; // the cap in config/nimbus-toml/preflight-tribal-share.ts
    expect(
      questionWindowMs(DAY, PREFLIGHT_ANSWER_MS, longestCommandMs + WAY_BACK_MS),
    ).toBeGreaterThan(9 * MINUTE);
  });

  test("an owner waits about two minutes for a delegate at the most", () => {
    expect(DELEGATE_WINDOW_MAX_MS + WAY_BACK_MS).toBeLessThanOrEqual(125_000);
  });
});
