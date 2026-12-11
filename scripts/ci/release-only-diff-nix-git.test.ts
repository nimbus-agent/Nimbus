import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nixRelease, renderNixRelease } from "../release/nix-release-json.ts";
import { classifyDiff, NIX_RELEASE_FILE, releaseManagedFiles } from "./release-only-diff.ts";

// The judge on diffs git itself wrote, with the flags release-only-diff.ts's main passes: the
// fixtures in release-only-diff-nix.test.ts pair lines by position and cannot place a line in
// another JSON object.

const sums = (v: string, salt: string) =>
  [
    `${"1".repeat(63)}${salt}  nimbus-headless-linux-amd64-v${v}.tar.gz`,
    `${"2".repeat(63)}${salt}  nimbus-headless-macos-arm64.tar.gz`,
  ].join("\n");
const OLD = renderNixRelease(nixRelease("12.6.0", sums("12.6.0", "a")));
const NEW = renderNixRelease(nixRelease("12.7.0", sums("12.7.0", "b")));
const managed = releaseManagedFiles({ packages: { ".": {} } });

function gitDiff(after: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-nix-diff-"));
  const run = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString();
  };
  try {
    run("init", "-q");
    run("config", "user.email", "t@example.invalid");
    run("config", "user.name", "t");
    run("config", "core.autocrlf", "false");
    writeFileSync(join(dir, "nix-release.json"), OLD);
    run("add", ".");
    run("commit", "-q", "-m", "old");
    writeFileSync(join(dir, "nix-release.json"), after);
    const diff = run("diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-renames");
    return diff.replaceAll("nix-release.json", NIX_RELEASE_FILE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("nix/release.json bump, judged on a real git diff", () => {
  test("the generated bump is release-only", () => {
    expect(classifyDiff(gitDiff(NEW), managed, "nix")).toMatchObject({ releaseOnly: true });
  });

  test("the version moved into a platform's object (same lines, same order) is a full run", () => {
    const lines = NEW.split("\n");
    const versionAt = lines.findIndex((l) => l.includes('"version"'));
    const objectAt = lines.findIndex((l) => l.includes('"x86_64-linux": {'));
    const [version] = lines.splice(versionAt, 1);
    lines.splice(objectAt, 0, version ?? "");
    const moved = lines.join("\n");
    expect(moved).not.toBe(NEW);
    expect(JSON.parse(moved).version).toBeUndefined();
    expect(classifyDiff(gitDiff(moved), managed, "nix").releaseOnly).toBe(false);
  });
});
