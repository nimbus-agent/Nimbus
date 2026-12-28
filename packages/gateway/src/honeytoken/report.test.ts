import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import {
  bindHoneytokenSink,
  flushHoneytokenSightings,
  type HoneytokenSighting,
  reportHoneytokenHit,
} from "./report.ts";

let calls: number;
let fails: boolean;
let written: HoneytokenSighting[];
beforeEach(() => {
  jest.useFakeTimers();
  calls = 0;
  fails = false;
  written = [];
  bindHoneytokenSink((batch) => {
    calls += 1;
    if (fails) throw new Error("database is locked");
    written.push(...batch);
  });
});
afterEach(() => {
  bindHoneytokenSink(undefined);
  jest.useRealTimers();
});

test("a burst is one write", () => {
  for (let i = 0; i < 20; i++) reportHoneytokenHit(["a"], "log", String(i));
  jest.advanceTimersByTime(1);
  expect(calls).toBe(1);
  expect(written).toHaveLength(20);
});

test("a write that fails is tried again by itself, later each time and at most a minute apart", () => {
  fails = true;
  reportHoneytokenHit(["a"], "log", "x");
  jest.advanceTimersByTime(1);
  expect(calls).toBe(1);
  jest.advanceTimersByTime(1_000);
  expect(calls).toBe(2);
  jest.advanceTimersByTime(1_000);
  expect(calls).toBe(2);
  jest.advanceTimersByTime(10 * 60_000);
  const soFar = calls;
  jest.advanceTimersByTime(60_000);
  expect(calls).toBe(soFar + 1);
  fails = false;
  jest.advanceTimersByTime(60_000);
  expect(written).toMatchObject([{ honeytokenId: "a", detail: "x" }]);
  const done = calls;
  jest.advanceTimersByTime(10 * 60_000);
  expect(calls).toBe(done);
});

test("unbinding drops the retry, and a flush by hand takes its place", () => {
  fails = true;
  reportHoneytokenHit(["a"], "log", "x");
  jest.advanceTimersByTime(1);
  fails = false;
  flushHoneytokenSightings();
  expect(written).toHaveLength(1);
  fails = true;
  reportHoneytokenHit(["b"], "log", "y");
  jest.advanceTimersByTime(1);
  const before = calls;
  bindHoneytokenSink(undefined);
  jest.advanceTimersByTime(60_000);
  expect(calls).toBe(before);
});
