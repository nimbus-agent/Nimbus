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
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..", "..");

const REPLACES_A_MODULE = [
  "packages/gateway/src/chatops/chatops-bot-spawn-call.test.ts",
  "packages/gateway/src/connectors/connector-writes/lambda-before-state.test.ts",
  "packages/gateway/src/platform/chatops-agent-invoker-boot.test.ts",
  "packages/gateway/src/platform/index.test.ts",
  "packages/gateway/src/vault/factory.test.ts",
  "packages/gateway/test/e2e/run-ask-conversational.e2e.test.ts",
  "packages/gateway/test/unit/connectors/lazy-mesh/connector-spawns.test.ts",
];

/** A call, not a mention: the comments that explain this rule spell the name too. */
const CALL = String.raw`^[[:space:]]*(await |void )?mock\.module\(`;

test("no other gateway test replaces a module", () => {
  // `git grep`, because reading the two thousand test files here takes longer than a test may.
  const grep = spawnSync(
    "git",
    ["grep", "--no-index", "-lE", CALL, "--", "packages/gateway/src", "packages/gateway/test"],
    { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true },
  );
  expect(grep.stderr).toBe("");
  expect(grep.stdout.trim().split(/\r?\n/).sort()).toEqual(REPLACES_A_MODULE);
});
