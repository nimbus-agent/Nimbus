import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseNimbusTimeToml, weekStartFor } from "./time-toml.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-time-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("each first day, whatever its case; Monday without one", () => {
  expect(parseNimbusTimeToml('[time]\nweek_start = "sunday"').weekStart).toBe("sunday");
  expect(parseNimbusTimeToml('[time]\nweek_start = "Saturday" # here').weekStart).toBe("saturday");
  expect(parseNimbusTimeToml('[other]\nweek_start = "sunday"').weekStart).toBe("monday");
  expect(parseNimbusTimeToml('[time]\nother = "x"').weekStart).toBe("monday");
});

test("another day is refused, and the loader falls back to Monday", () => {
  for (const bad of ['"tuesday"', '""', "7", "true"]) {
    expect(() => parseNimbusTimeToml(`[time]\nweek_start = ${bad}`)).toThrow("must be one of");
  }
  writeFileSync(join(dir, "nimbus.toml"), '[time]\nweek_start = "tuesday"\n');
  expect(weekStartFor(dir)).toBe("monday");
});

test("read from the owner's file; the default without one", () => {
  expect(weekStartFor(undefined)).toBe("monday");
  expect(weekStartFor(dir)).toBe("monday");
  writeFileSync(join(dir, "nimbus.toml"), '[time]\nweek_start = "sunday"\n');
  expect(weekStartFor(dir)).toBe("sunday");
});
