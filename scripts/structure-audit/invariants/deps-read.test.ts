// Static rule D53 (Phase 12 slice 7, invariant I66): the deps-update upstream read is built in one module and reached
// through one late-bound executor. Each clause is red-proved on a fixture, and the real tree is clean with the reader
// anchored.
import { describe, expect, test } from "bun:test";
import { iterateSourceFiles } from "../lib.ts";
import type { FileEntry } from "./_shared.ts";
import { checkDepsReadConfinement, DEPS_READER } from "./deps-read.ts";
import { RULE_ANCHORS } from "./rule-anchors.ts";

const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const SRC = "packages/gateway/src/";
const rules = (files: FileEntry[]): string[] => checkDepsReadConfinement(files).map((v) => v.rule);

const GOOD: FileEntry[] = [
  file(
    DEPS_READER,
    [
      'import { mcpClientToolKey } from "../../connectors/lazy-mesh/tool-map.ts";',
      'import { beforeReplyJson } from "../../connectors/connector-writes/before-select.ts";',
      'import { DEPS_READ_ACTION_TYPE, DEPS_READ_TOOL_ID } from "../../engine/deps-read.ts";',
      "const a = { type: DEPS_READ_ACTION_TYPE, payload: { mcpToolId: mcpClientToolKey('github', DEPS_READ_TOOL_ID) } };",
    ].join("\n"),
  ),
  file(
    `${SRC}engine/deps-read.ts`,
    'export const DEPS_READ_ACTION_TYPE = "github.deps.read"; export const DEPS_READ_TOOL_ID = "x"; export function isDepsReadActionType() {}',
  ),
  file(
    `${SRC}connectors/registry.ts`,
    "if (isDepsReadActionType(t) && k === DEPS_READ_TOOL_ID) {}",
  ),
  file(
    `${SRC}engine/deps-read-executor.ts`,
    "export function buildDepsReadExecutor() {} export function buildDepsReadHandle() {}",
  ),
  file(
    `${SRC}platform/deps-read-executor-slot.ts`,
    "export function createDepsReadExecutorSlot(): DepsReadExecutorSlot {}",
  ),
  file(
    `${SRC}platform/assemble.ts`,
    "const depsRead = createDepsReadExecutorSlot(); ipcOpts.depsRead = depsRead;",
  ),
  file(`${SRC}platform/types.ts`, "depsRead: DepsReadExecutorSlot;"),
  file(`${SRC}gateway-main.ts`, "platform.depsRead.bind(buildDepsReadHandle({}));"),
  file(`${SRC}ipc/server/options.ts`, "depsRead?: Pick<DepsReadExecutorSlot, 'current'>;"),
  file(`${SRC}ipc/server/dispatchers/core-rpcs.ts`, "depsRead: ctx.options.depsRead,"),
  file(`${SRC}ipc/agents-rpc/_shared.ts`, "readonly depsRead?: unknown;"),
  file(`${SRC}ipc/agents-rpc/handlers-deps.ts`, "const h = ctx.depsRead?.current();"),
];

describe("D53 - the deps-update upstream read is confined", () => {
  test("the control: the allowed shape is clean", () => {
    expect(rules(GOOD)).toEqual([]);
  });

  test("FAILS when another module spells the type or builds, tests or names the tool of a deps read", () => {
    expect(
      rules([...GOOD, file(`${SRC}engine/agent.ts`, 'const t = "github" + ".deps.read";')]),
    ).toEqual(["deps-read-type-confined"]);
    expect(
      rules([...GOOD, file(`${SRC}automation/x.ts`, 'const t = "github.deps.read";')]),
    ).toEqual(["deps-read-type-confined"]);
    expect(
      rules([...GOOD, file(`${SRC}chatops/x.ts`, "const a = { type: DEPS_READ_ACTION_TYPE };")]),
    ).toEqual(["deps-read-type-confined"]);
    expect(
      rules([...GOOD, file(`${SRC}engine/executor.ts`, "if (isDepsReadActionType(t)) skip();")]),
    ).toEqual(["deps-read-type-confined"]);
    expect(
      rules([...GOOD, file(`${SRC}agents/_lib/x.ts`, "const id = DEPS_READ_TOOL_ID;")]),
    ).toEqual(["deps-read-type-confined"]);
  });

  test("FAILS when the executor or the slot is reached anywhere but its wiring files", () => {
    for (const [rel, text] of [
      [`${SRC}automation/workflow-runner.ts`, "const h = buildDepsReadHandle({});"],
      [`${SRC}chatops/x.ts`, "const s = createDepsReadExecutorSlot();"],
      [`${SRC}fleet/x.ts`, "buildDepsReadExecutor(p).execute(a);"],
      [`${SRC}ipc/agents-rpc.ts`, "const h = ctx.options.depsRead;"],
      [`${SRC}mcp-sink/x.ts`, "let s: DepsReadExecutorSlot;"],
    ] as const) {
      expect(rules([...GOOD, file(rel, text)]), rel).toEqual(["deps-read-wiring-confined"]);
    }
  });

  test("FAILS on a literal property access that hides the name in a string", () => {
    expect(rules([...GOOD, file(`${SRC}ipc/x.ts`, "const h = ctx.options['depsRead'];")])).toEqual([
      "deps-read-wiring-confined",
    ]);
    expect(
      rules([...GOOD, file(`${SRC}ipc/y.ts`, 'const t = e["DEPS_READ_ACTION_TYPE"];')]),
    ).toEqual(["deps-read-type-confined"]);
  });

  test("bracket access follows the dotted form's permissions and ignores strings and array literals", () => {
    expect(
      rules([
        ...GOOD,
        file(`${SRC}ipc/server/dispatchers/core-rpcs.ts`, 'const h = ctx.options["depsRead"];'),
      ]),
    ).toEqual([]);
    expect(
      rules([
        ...GOOD,
        file(`${SRC}automation/x.ts`, `const help = 'Use o["depsRead"]';`),
        file(`${SRC}automation/y.ts`, 'const fields = ["depsRead"];'),
      ]),
    ).toEqual([]);
  });

  test("FAILS when the reader reaches chatops, egress, federation or share, another connector module, or the network", () => {
    for (const seg of ["chatops", "egress", "federation", "share"]) {
      expect(rules([file(DEPS_READER, `import { x } from "../../${seg}/y.ts";`)])).toContain(
        "deps-read-forbidden-import",
      );
    }
    expect(
      rules([
        file(
          DEPS_READER,
          'import { createConnectorDispatcher } from "../../connectors/registry.ts";',
        ),
      ]),
    ).toContain("deps-read-forbidden-import");
    expect(
      rules([file(DEPS_READER, 'const r = await fetch("https://api.github.com");')]),
    ).toContain("deps-read-no-network");
    expect(rules([file(DEPS_READER, 'import https from "node:https";')])).toContain(
      "deps-read-no-network",
    );
    expect(rules([file(DEPS_READER, "const r = Bun.fetch(u);")])).toContain("deps-read-no-network");
  });

  test("tests and comments are exempt", () => {
    expect(
      rules([
        ...GOOD,
        file(
          `${SRC}ipc/x.test.ts`,
          "buildDepsReadHandle(); depsRead; DEPS_READ_ACTION_TYPE; 'github.deps.read';",
        ),
        file(
          `${SRC}ipc/y.ts`,
          "// depsRead, buildDepsReadExecutor and github.deps.read in a comment",
        ),
      ]),
    ).toEqual([]);
  });

  test("the real tree is clean and the reader is anchored", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(RULE_ANCHORS).toContain(DEPS_READER);
    expect(files.some((f) => f.relPath === DEPS_READER)).toBe(true);
    expect(checkDepsReadConfinement(files)).toEqual([]);
  });
});
