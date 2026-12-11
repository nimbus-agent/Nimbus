import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * release-please's json updater re-serialises a `type: "json"` extra-file with
 * `JSON.stringify(parsed, null, <detected indent>)` and keeps the trailing newline. A file
 * that is not already in that form (an inline array, say) gets reformatted by the first
 * release PR, so the PR touches more than the version and is no longer release-only
 * (`scripts/ci/release-only-diff.ts`). Each json extra-file must already be canonical.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonExtraFiles(): string[] {
  const config: unknown = JSON.parse(
    readFileSync(join(REPO_ROOT, ".release-please-config.json"), "utf8"),
  );
  const packages = isRecord(config) ? config["packages"] : undefined;
  if (!isRecord(packages)) return [];
  const paths: string[] = [];
  for (const pkg of Object.values(packages)) {
    const extra = isRecord(pkg) ? pkg["extra-files"] : undefined;
    if (!Array.isArray(extra)) continue;
    for (const entry of extra) {
      if (isRecord(entry) && entry["type"] === "json" && typeof entry["path"] === "string") {
        paths.push(entry["path"]);
      }
    }
  }
  return paths;
}

function canonicalJson(text: string): string {
  return `${JSON.stringify(JSON.parse(text), null, 2)}\n`;
}

describe("release-please json extra-files are already in release-please's own format", () => {
  test("canonicalJson expands an inline array (the drift this guards)", () => {
    const inline = '{\n  "externalBin": ["a", "b"]\n}\n';
    expect(canonicalJson(inline)).not.toBe(inline);
    expect(canonicalJson(canonicalJson(inline))).toBe(canonicalJson(inline));
  });

  const files = jsonExtraFiles();

  test("the config lists the desktop shell's tauri.conf.json", () => {
    expect(files).toContain("packages/ui/src-tauri/tauri.conf.json");
  });

  for (const relPath of files) {
    test(`${relPath} is JSON.stringify(_, null, 2) + "\\n"`, () => {
      const text = readFileSync(join(REPO_ROOT, relPath), "utf8");
      expect(text).toBe(canonicalJson(text));
    });
  }
});
