/**
 * Which gateway tests replace a module with `mock.module`.
 *
 * The replacement holds for every test file in the same process, and Bun does not undo it. CI's
 * Linux run shares processes, so a replacement nobody undid changed what unrelated tests saw, and
 * only when the files ran in one order: the last one sent a spawn test's fake OAuth tokens to the
 * connector sync tests (2026-12-22).
 *
 * Pass the dependency in as a parameter instead, as `connector-spawns.ts` does with its token
 * getters. The files below each put the module back, or pass through to it. The list only shrinks.
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { stripComments } from "./lib.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");

const REPLACES_A_MODULE = [
  "packages/gateway/src/chatops/chatops-bot-spawn-call.test.ts",
  "packages/gateway/src/connectors/connector-writes/lambda-before-state.test.ts",
  "packages/gateway/src/platform/chatops-agent-invoker-boot.test.ts",
  "packages/gateway/src/platform/index.test.ts",
  "packages/gateway/src/vault/factory.test.ts",
  "packages/gateway/test/e2e/run-ask-conversational.e2e.test.ts",
  "packages/gateway/test/unit/connectors/lazy-mesh/connector-spawns.test-helpers.ts",
];

/** A call anywhere in the code, also inside a callback. A comment that spells the name is not one. */
function replacesAModule(source: string): boolean {
  return /\bmock\.module\s*\(/.test(stripComments(source));
}

/** Throws when the scan did not finish: that says nothing about which files replace a module. */
function filesReplacingAModule(): string[] {
  // `git grep` first, because reading the two thousand test files here takes longer than a test may.
  const grep = spawnSync(
    "git",
    [
      "grep",
      "--no-index",
      "-lE",
      String.raw`mock\.module[[:space:]]*\(`,
      "--",
      "packages/gateway/src",
      "packages/gateway/test",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true },
  );
  if (grep.error !== undefined || grep.status === null || grep.status > 1 || grep.stderr !== "") {
    const why = grep.error?.message ?? (grep.stderr || `exit ${grep.status}`);
    throw new Error(`the scan for mock.module did not finish: ${why}`);
  }
  return grep.stdout
    .split(/\r?\n/)
    .filter((file) => file !== "")
    .filter((file) => replacesAModule(readFileSync(join(REPO_ROOT, file), "utf8")))
    .sort();
}

test("a call counts wherever it stands, a mention in a comment does not", () => {
  expect(replacesAModule('beforeAll(() => mock.module("x", () => ({})));')).toBe(true);
  expect(replacesAModule('await mock.module ("x", () => ({}));')).toBe(true);
  expect(replacesAModule('// mock.module("x", ...) would leak\nconst a = 1;')).toBe(false);
});

test("no other gateway test replaces a module", () => {
  expect(filesReplacingAModule()).toEqual(REPLACES_A_MODULE);
});
