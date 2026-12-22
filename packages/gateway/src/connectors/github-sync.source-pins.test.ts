/**
 * Source pins for the modules behind `github-sync.ts`: the GitHub Enterprise Server rules that hold
 * for the facade hold for every module that sends a request or reads a candidate for one.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dir, "github-sync");

const MODULES = readdirSync(DIR)
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .map((name) => ({ name, text: readFileSync(join(DIR, name), "utf8") }));

describe("github-sync modules: GHES source pins", () => {
  test("the folder is not empty, so the pins below have a subject", () => {
    expect(MODULES.map((m) => m.name)).toContain("events-sync.ts");
    expect(MODULES.some((m) => m.text.includes("fetchSameOriginOnly("))).toBe(true);
  });

  test("no module hard-codes api.github.com or opts out of the origin filter", () => {
    for (const m of MODULES) {
      expect(m.text, m.name).not.toContain("api.github.com");
      expect(m.text, m.name).not.toContain("anyOrigin");
    }
  });

  test("every PAT-bearing fetch goes through fetchSameOriginOnly", () => {
    for (const m of MODULES) {
      expect(m.text, m.name).not.toMatch(/(?<![.\w])fetch\(/);
      expect(m.text, m.name).not.toMatch(/\bfetchImpl\(/);
    }
  });

  test("no module reads the PAT or the base beside readGithubCredentialPair", () => {
    for (const m of MODULES) {
      expect(m.text, m.name).not.toMatch(/getSecret\(\s*["']pat["']/);
      expect(m.text, m.name).not.toContain("resolveGithubBase(");
    }
  });
});
