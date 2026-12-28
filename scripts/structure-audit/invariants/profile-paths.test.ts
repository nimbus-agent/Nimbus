import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../lib.ts";
import { checkProfilePaths, PROFILE_FOLDER_READERS } from "./profile-paths.ts";

const REPO = join(import.meta.dir, "..", "..", "..");
const rules = (relPath: string, contents: string): string[] =>
  checkProfilePaths([{ relPath, contents }]).map((v) => v.rule);

describe("profile-folder-readers", () => {
  test("refuses either folder in a file that is not listed", () => {
    for (const name of ["runtimeDir", "baseConfigDir"]) {
      const file = "packages/gateway/src/engine/new-reader.ts";
      expect(rules(file, `const d = paths.${name};`)).toEqual(["profile-folder-readers"]);
      expect(rules("packages/cli/src/commands/new.ts", `const { ${name} } = paths;`)).toEqual([
        "profile-folder-readers",
      ]);
    }
  });

  test("passes a listed reader, a comment, a test file and another package", () => {
    const read = "const d = paths.runtimeDir;";
    expect(rules("packages/cli/src/paths.ts", read)).toEqual([]);
    expect(rules("packages/gateway/src/engine/x.ts", "// paths.runtimeDir\n")).toEqual([]);
    expect(rules("packages/gateway/src/engine/x.test.ts", read)).toEqual([]);
    expect(rules("packages/gateway/src/testing/x.ts", read)).toEqual([]);
    expect(rules("packages/ui/src/x.ts", read)).toEqual([]);
  });

  test("every listed reader still names one, so the list cannot go stale", () => {
    for (const relPath of PROFILE_FOLDER_READERS) {
      const path = join(REPO, relPath);
      expect(existsSync(path), relPath).toBe(true);
      expect(stripComments(readFileSync(path, "utf8")), relPath).toMatch(
        /\b(?:runtimeDir|baseConfigDir)\b/,
      );
    }
  });
});

describe("profile-resolved-once", () => {
  test("refuses a resolver outside the path resolvers", () => {
    const gateway = "packages/gateway/src/platform/assemble.ts";
    expect(rules(gateway, "resolveActiveProfile({ configDir });")).toEqual([
      "profile-resolved-once",
    ]);
    for (const call of ["resolveCliActiveProfile(d)", "readCliProfile(d, env)"]) {
      expect(rules("packages/cli/src/commands/start.ts", call)).toEqual(["profile-resolved-once"]);
    }
  });

  test("passes the path resolvers", () => {
    const call = "resolveActiveProfile({ configDir });";
    expect(rules("packages/gateway/src/platform/paths.ts", call)).toEqual([]);
    expect(rules("packages/cli/src/paths.ts", "readCliProfile(d, env);")).toEqual([]);
  });
});
