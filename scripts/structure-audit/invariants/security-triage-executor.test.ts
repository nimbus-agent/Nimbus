// scripts/structure-audit/invariants/security-triage-executor.test.ts
// Phase 12 slice 5 (T8): the owner's security triage executor joins two static rules. D39(e): its
// builder `buildSecurityTriageExecutor` is named only by `engine/run-ask.ts` (its definition) and
// `gateway-main.ts` (the one binding). D40(b): `newSecurityTriageExecutor` is a before-state runner
// carrier in run-ask.ts; a runner anywhere else in that file is still a violation. Each clause is
// red-proved on a fixture.
import { describe, expect, test } from "bun:test";
import type { FileEntry } from "./_shared.ts";
import { checkBeforeStateRead, checkModelWriteDoor } from "./model-write-door-bound-writes.ts";

const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const SRC = "packages/gateway/src/";

describe("D39(e): buildSecurityTriageExecutor is confined to run-ask.ts and gateway-main.ts", () => {
  const rules = (files: FileEntry[]): string[] => checkModelWriteDoor(files).map((v) => v.rule);

  test("the control: the definition and the one binding are clean", () => {
    expect(
      rules([
        file(`${SRC}engine/run-ask.ts`, "export function buildSecurityTriageExecutor(p) {}"),
        file(`${SRC}gateway-main.ts`, "const ex = buildSecurityTriageExecutor(p);"),
      ]),
    ).toEqual([]);
  });

  test("FAILS anywhere else, including the IPC handler and the platform assembly", () => {
    for (const rogue of [
      `${SRC}ipc/security-triage-rpc.ts`,
      `${SRC}platform/assemble.ts`,
      `${SRC}ipc/rogue.ts`,
      `${SRC}engine/agent.ts`,
    ]) {
      expect(rules([file(rogue, "const ex = buildSecurityTriageExecutor(p);")]), rogue).toEqual([
        "connector-write-builders-confined",
      ]);
    }
  });
});

describe("D40(b): newSecurityTriageExecutor is a before-state runner carrier", () => {
  const BEFORE = file(
    `${SRC}engine/before-state.ts`,
    'const S = ".before.read";\nexport function createBeforeStateRunner() {}\nexport function isBeforeReadActionType() {}',
  );
  const EXEC = file(`${SRC}engine/executor.ts`, "if (isBeforeReadActionType(action.type)) {}");
  const REG = file(
    `${SRC}connectors/registry.ts`,
    "if (!isBeforeReadActionType(t)) return; // .before.read",
  );
  const runAsk = (body: string) =>
    file(
      `${SRC}engine/run-ask.ts`,
      `import { createBeforeStateRunner } from "./before-state.ts";\n${body}`,
    );
  const rules = (files: FileEntry[]): string[] => checkBeforeStateRead(files).map((v) => v.rule);

  test("the control: a runner inside newSecurityTriageExecutor is clean", () => {
    const ok = runAsk(
      "function newSecurityTriageExecutor(p) {\n  return x(createBeforeStateRunner({ readsEveryOrigin: true }));\n}\n",
    );
    expect(rules([BEFORE, EXEC, REG, ok])).toEqual([]);
  });

  test("FAILS on a runner in the public builder beside the carrier", () => {
    const stray = runAsk(
      "export function buildSecurityTriageExecutor(p) {\n  return x(createBeforeStateRunner());\n}\nfunction newSecurityTriageExecutor(p) {\n  return x(createBeforeStateRunner());\n}\n",
    );
    expect(rules([BEFORE, EXEC, REG, stray])).toEqual(["before-state-runner-confined"]);
  });

  test("FAILS on a runner in a near-miss name, and outside run-ask.ts", () => {
    const nearMiss = runAsk(
      "function newSecurityTriageExecutorX(p) {\n  return x(createBeforeStateRunner());\n}\n",
    );
    expect(rules([BEFORE, EXEC, REG, nearMiss])).toEqual(["before-state-runner-confined"]);
    const elsewhere = file(
      `${SRC}ipc/security-triage-rpc.ts`,
      "function newSecurityTriageExecutor(p) {\n  return x(createBeforeStateRunner());\n}\n",
    );
    expect(rules([BEFORE, EXEC, REG, runAsk(""), elsewhere])).toEqual([
      "before-state-runner-confined",
    ]);
  });
});
