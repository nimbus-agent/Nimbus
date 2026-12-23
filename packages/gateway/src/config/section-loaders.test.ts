import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECTION_LOADERS } from "./section-loaders.ts";

const empty = mkdtempSync(join(tmpdir(), "nimbus-section-loaders-"));
writeFileSync(join(empty, "nimbus.toml"), "");
afterAll(() => rmSync(empty, { recursive: true, force: true }));

describe("SECTION_LOADERS", () => {
  test.each(Object.keys(SECTION_LOADERS))("[%s] missing from the file is not an error", (id) => {
    expect(() => SECTION_LOADERS[id]?.(empty)).not.toThrow();
  });
});
