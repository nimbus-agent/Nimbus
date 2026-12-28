import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../lib/root.ts";
import { stripComments } from "./lib.ts";

/** Non-test sources under `dir` whose path matches, comments removed. */
function sources(dir: string, pattern: string): { file: string; code: string }[] {
  const root = join(REPO_ROOT, dir);
  return [...new Bun.Glob(pattern).scanSync({ cwd: root })]
    .filter((f) => !f.endsWith(".test.ts"))
    .map((f) => ({ file: f, code: stripComments(readFileSync(join(root, f), "utf8")) }));
}

// An option the CLI parses is a string literal that is the option alone ("--token").
const parsed = new Set(
  ["connector*.ts", "connector*/*.ts"]
    .flatMap((pattern) => sources("packages/cli/src/commands", pattern))
    .flatMap((s) => [...s.code.matchAll(/["'`](--[a-z][a-z0-9-]*)["'`]/g)].map((m) => m[1] ?? "")),
);

describe("options named by the gateway's connector messages", () => {
  test("every --option is one the CLI takes", () => {
    const handlers = sources("packages/gateway/src/ipc/connector-rpc-handlers", "**/*.ts");
    const unknown = handlers.flatMap((s) =>
      [...s.code.matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)]
        .filter((m) => !parsed.has(m[0]))
        .map((m) => `${s.file}: ${m[0]}`),
    );
    expect(handlers.length).toBeGreaterThan(10);
    expect(unknown).toEqual([]);
  });
});
