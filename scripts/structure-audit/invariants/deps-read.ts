// D53 (Phase 12 slice 7, invariant I66): the deps-update upstream read is built in ONE module and reached through ONE
// late-bound executor. Rule ids, over the non-test files of `packages/gateway/src/`, comments stripped:
//   `deps-read-type-confined`: the text `.deps.read` (so `github.deps.read`) only in `engine/deps-read.ts`; the
//       identifier `DEPS_READ_ACTION_TYPE` only there and in the reader (`agents/_lib/deps-upstream.ts`, its one
//       builder); `isDepsReadActionType` only there and in `connectors/registry.ts` (the dispatcher guard);
//       `DEPS_READ_TOOL_ID` only in those three. No other module can build an action the dispatcher treats as a deps
//       read, or test for one;
//   `deps-read-wiring-confined`: the executor's identifiers (`buildDepsReadExecutor`, `buildDepsReadHandle`,
//       `createDepsReadExecutorSlot`, `DepsReadExecutorSlot`) and the option and service name `depsRead` only where the
//       read is built and wired: the builder (`engine/deps-read-executor.ts`), the slot
//       (`platform/deps-read-executor-slot.ts`), `platform/assemble.ts`, `platform/types.ts`, `gateway-main.ts`,
//       `ipc/server/options.ts`, `ipc/server/dispatchers/core-rpcs.ts`, `ipc/agents-rpc/_shared.ts` and the agents
//       handler `ipc/agents-rpc/handlers-deps.ts`, so a schedule, the model, an outside agent, ChatOps or a sync pass
//       cannot reach the executor; a literal element access (`o["depsRead"]`) follows the same permissions;
//   `deps-read-forbidden-import` / `deps-read-no-network`: the reader imports nothing from `chatops/`, `egress/`,
//       `federation/` or `share/` (its read reaches the wire only through the executor's dispatcher, whose I29 row it
//       cannot skip), imports `connectors/` only for the two pure helpers it needs (`lazy-mesh/tool-map.ts`,
//       `connector-writes/before-select.ts`), and uses no network primitive.
// Stated bounds: a text scan, so a dynamically composed name or type evades it, and a second use inside an allowed
// file is exempt whole-file. The other halves are behavioural and pinned in `security-invariants/i66-deps-read.test.ts`:
// the dispatcher lets the type reach only `github_issue_search`, the executor asks nobody and has no delegation, and
// the reader re-validates the repository and the version before it builds the action.
import { stripComments, stripStringLiterals } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";
import { checkConfinement, D45_FORBIDDEN_SEGMENT_RE } from "./extension-grants-eval.ts";

const SRC = "packages/gateway/src/";
const TYPE_FILE = `${SRC}engine/deps-read.ts`;
export const DEPS_READER = `${SRC}agents/_lib/deps-upstream.ts`;
const REGISTRY = `${SRC}connectors/registry.ts`;
const WIRING: readonly string[] = [
  `${SRC}engine/deps-read-executor.ts`,
  `${SRC}platform/deps-read-executor-slot.ts`,
  `${SRC}platform/assemble.ts`,
  `${SRC}platform/types.ts`,
  `${SRC}gateway-main.ts`,
  `${SRC}ipc/server/options.ts`,
  `${SRC}ipc/server/dispatchers/core-rpcs.ts`,
  `${SRC}ipc/agents-rpc/_shared.ts`,
  `${SRC}ipc/agents-rpc/handlers-deps.ts`,
];
const SUFFIX_RE = /\.deps\.read\b/g;
/** Each confined name and the files it may appear in (its definition included). */
const NAME_ALLOWED: ReadonlyMap<string, readonly string[]> = new Map([
  ["DEPS_READ_ACTION_TYPE", [TYPE_FILE, DEPS_READER]],
  ["isDepsReadActionType", [TYPE_FILE, REGISTRY]],
  ["DEPS_READ_TOOL_ID", [TYPE_FILE, REGISTRY, DEPS_READER]],
  ["buildDepsReadExecutor", WIRING],
  ["buildDepsReadHandle", WIRING],
  ["createDepsReadExecutorSlot", WIRING],
  ["DepsReadExecutorSlot", WIRING],
  ["depsRead", WIRING],
]);
const NAMES = [...NAME_ALLOWED.keys()].join("|");
const NAME_RE = new RegExp(`\\b(${NAMES})\\b`, "g");
// A literal element access (`ns["depsRead"]`) keeps its name inside a string, which the string-stripped scan blanks,
// so it is matched on the comment-free text: an expression end (identifier, `)` or `]`) immediately before `[`, and
// that `[` must survive string blanking (so one inside a string, or an array literal, is not one).
const BRACKET_RE = new RegExp(`(?<=[\\w$)\\]]\\s*)\\[\\s*["'\`](${NAMES})["'\`]\\s*\\]`, "g");
const ALLOWED_CONNECTOR_IMPORT_RE =
  /connectors\/(?:connector-writes\/before-select|lazy-mesh\/tool-map)\.ts$/;

const ruleOf = (name: string): string =>
  WIRING === NAME_ALLOWED.get(name) ? "deps-read-wiring-confined" : "deps-read-type-confined";

export function checkDepsReadConfinement(files: readonly FileEntry[]): Violation[] {
  const out: Violation[] = [];
  const add = (rule: string, f: FileEntry, src: string, index: number | undefined): void => {
    const line = src.slice(0, index).split("\n").length;
    out.push({
      rule,
      file: f.relPath,
      line,
      snippet: (f.contents.split("\n")[line - 1] ?? "").trim(),
    });
  };
  for (const f of files) {
    if (/\.test(?:-helpers)?\.ts$/.test(f.relPath) || !f.relPath.startsWith(SRC)) continue;
    const commentFree = stripComments(f.contents);
    const code = stripStringLiterals(commentFree);
    if (f.relPath !== TYPE_FILE) {
      for (const m of commentFree.matchAll(SUFFIX_RE)) {
        add("deps-read-type-confined", f, commentFree, m.index);
      }
    }
    for (const m of code.matchAll(NAME_RE)) {
      const name = m[1] ?? "";
      if (!(NAME_ALLOWED.get(name) ?? []).includes(f.relPath)) add(ruleOf(name), f, code, m.index);
    }
    for (const m of commentFree.matchAll(BRACKET_RE)) {
      if (code[m.index] !== "[") continue;
      const name = m[1] ?? "";
      if (!(NAME_ALLOWED.get(name) ?? []).includes(f.relPath)) {
        add(ruleOf(name), f, commentFree, m.index);
      }
    }
  }
  out.push(
    ...checkConfinement(files, {
      inScope: (relPath) => relPath === DEPS_READER,
      forbiddenSegmentRe: D45_FORBIDDEN_SEGMENT_RE,
      forbiddenImportRule: "deps-read-forbidden-import",
      noNetworkRule: "deps-read-no-network",
      allowTarget: (target) => ALLOWED_CONNECTOR_IMPORT_RE.test(target),
    }),
  );
  return out;
}
