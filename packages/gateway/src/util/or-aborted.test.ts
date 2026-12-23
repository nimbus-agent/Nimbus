import { describe, expect, test } from "bun:test";
import { orAborted } from "./or-aborted.ts";

describe("orAborted", () => {
  test("gives the work's own result or error while nothing is aborted", async () => {
    const { signal } = new AbortController();
    expect(await orAborted(Promise.resolve(7), signal)).toBe(7);
    await expect(orAborted(Promise.reject(new Error("own")), signal)).rejects.toThrow("own");
  });

  test("an abort ends the wait with its reason, before and during it", async () => {
    const stop = new AbortController();
    const never = new Promise<void>(() => {});
    const during = orAborted(never, stop.signal).catch((e: unknown) => e);
    stop.abort(new Error("stopped"));
    expect(String(await during)).toBe("Error: stopped");
    await expect(orAborted(never, stop.signal)).rejects.toThrow("stopped");
  });
});
