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

  test("FAILS on the same access after an optional chain or a non-null assertion, and allows it in the wiring", () => {
    for (const access of [
      'platform?.["depsRead"]',
      'platform!["depsRead"]',
      "platform! ?.['depsRead']",
    ]) {
      expect(rules([...GOOD, file(`${SRC}ipc/x.ts`, `const h = ${access};`)]), access).toEqual([
        "deps-read-wiring-confined",
      ]);
      expect(
        rules([...GOOD, file(`${SRC}ipc/server/dispatchers/core-rpcs.ts`, `const h = ${access};`)]),
        access,
      ).toEqual([]);
    }
    expect(rules([...GOOD, file(`${SRC}automation/x.ts`, `const s = 'a?.["depsRead"]';`)])).toEqual(
      [],
    );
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
        file(`${SRC}automation/z.ts`, 'function f() {\n  return ["depsRead"];\n}'),
        file(`${SRC}automation/w.ts`, 'const t = typeof ["depsRead"];'),
        file(`${SRC}automation/v.ts`, 'return !["depsRead"];'),
      ]),
    ).toEqual([]);
    for (const code of [
      'return o["depsRead"];',
      'return areturn["depsRead"];',
      'x = $return["depsRead"];',
      'x = holder.return["depsRead"];',
      'x = holder?.in["depsRead"];',
      'x = a.new!["depsRead"];',
    ]) {
      expect(rules([...GOOD, file(`${SRC}ipc/x.ts`, code)]), code).toEqual([
        "deps-read-wiring-confined",
      ]);
    }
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

  test("FAILS when the reader's entry point is imported outside the deps agents", () => {
    const imp = 'import { readUpstreamIssues } from "./deps-upstream.ts";';
    for (const ok of [`${SRC}agents/_lib/deps-sections.ts`, `${SRC}agents/deps-update.ts`]) {
      expect(rules([...GOOD, file(ok, imp)]), ok).toEqual([]);
    }
    for (const bad of [
      `${SRC}incident/remediation.ts`,
      `${SRC}agents/security.ts`,
      `${SRC}agents/_lib/security-queries.ts`,
      `${SRC}ipc/agents-rpc/handlers-deps.ts`,
      // Slice 8 (W4): the deps-watch pass is index only, and the reserved `agents/deps-watch.ts` entry is dropped.
      `${SRC}agents/deps-watch.ts`,
      `${SRC}agents/_lib/deps-watch.ts`,
      `${SRC}agents/_lib/deps-watch-store.ts`,
    ]) {
      expect(rules([...GOOD, file(bad, imp)]), bad).toEqual(["deps-read-entry-confined"]);
    }
  });

  test("FAILS when the deps-watch pass imports a sending module, any connectors/ module (types too), or the network", () => {
    const watch = `${SRC}agents/_lib/deps-watch.ts`;
    for (const seg of ["chatops", "connectors", "egress", "federation", "share"]) {
      expect(rules([file(watch, `import { x } from "../../${seg}/y.ts";`)]), seg).toEqual([
        "deps-watch-forbidden-import",
      ]);
    }
    expect(
      rules([
        file(
          `${SRC}agents/_lib/deps-watch-store.ts`,
          'import type { T } from "../../connectors/t.ts";',
        ),
      ]),
    ).toEqual(["deps-watch-forbidden-import"]);
    expect(rules([file(watch, 'const r = await fetch("https://example.com");')])).toEqual([
      "deps-watch-no-network",
    ]);
    expect(rules([file(watch, 'import http from "node:http";')])).toContain(
      "deps-watch-no-network",
    );
    expect(rules([file(`${SRC}agents/_lib/deps-watch-refresher.ts`, "Bun.fetch(u);")])).toEqual([
      "deps-watch-no-network",
    ]);
  });

  test("the deps-watch clause: its index-only imports pass, and tests and other files are out of its scope", () => {
    const clean = [
      'import { assembleDepsUpdateWith } from "./deps-assemble.ts";',
      'import { dbRun } from "../../db/write.ts";',
      'import { createPassScheduler } from "../../util/pass-scheduler.ts";',
    ].join("\n");
    expect(rules([file(`${SRC}agents/_lib/deps-watch.ts`, clean)])).toEqual([]);
    const sending = 'import { x } from "../../connectors/registry.ts"; fetch(u);';
    expect(
      rules([
        file(`${SRC}agents/_lib/deps-watch.test.ts`, sending),
        file(`${SRC}agents/_lib/deps-watch.test-helpers.ts`, sending),
        file(
          `${SRC}agents/_lib/deps-sections.ts`,
          'import type { T } from "../../connectors/t.ts";',
        ),
      ]),
    ).toEqual([]);
  });

  test("FAILS when the run-ask executor internals are named outside run-ask.ts and the deps-read builder", () => {
    const run = file(
      `${SRC}engine/run-ask.ts`,
      "export function newExecutorOnChannel() {} export const NEVER_ASKED_CONSENT = {};",
    );
    const builder = file(
      `${SRC}engine/deps-read-executor.ts`,
      'import { NEVER_ASKED_CONSENT, newExecutorOnChannel } from "./run-ask.ts"; export function buildDepsReadExecutor() {}',
    );
    expect(
      rules([...GOOD.filter((g) => !g.relPath.endsWith("deps-read-executor.ts")), run, builder]),
    ).toEqual([]);
    expect(
      rules([
        ...GOOD,
        file(`${SRC}engine/my-executor.ts`, 'import { newExecutorOnChannel } from "./run-ask.ts";'),
      ]),
    ).toEqual(["run-ask-executor-internals-confined"]);
    expect(
      rules([
        ...GOOD,
        file(`${SRC}fleet/x.ts`, 'import { NEVER_ASKED_CONSENT } from "../engine/run-ask.ts";'),
      ]),
    ).toEqual(["run-ask-executor-internals-confined"]);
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
