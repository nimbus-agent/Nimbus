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
//       `connector-writes/before-select.ts`), and uses no network primitive;
//   `deps-read-entry-confined`: `readUpstreamIssues` (the reader's one export that makes the call) only in the reader,
//       the other `agents/_lib/deps-*.ts` modules except `agents/_lib/deps-watch*.ts` (slice 8), and
//       `agents/deps-update.ts`, so no other module can hand the reader an executor of its own;
//   `deps-watch-forbidden-import` / `deps-watch-no-network` (slice 8, W4): the deps-watch pass
//       (`agents/_lib/deps-watch*.ts`, tests excluded) imports nothing from `chatops/`, `connectors/` (not even a
//       type), `egress/`, `federation/` or `share/`, and uses no network primitive: it scores from the index alone;
//   `run-ask-executor-internals-confined`: `NEVER_ASKED_CONSENT` and `newExecutorOnChannel`, exported from
//       `engine/run-ask.ts` for the deps-read builder, only in `engine/run-ask.ts`, `engine/deps-read-executor.ts` and `engine/access-draft-executor.ts` (I71),
//       so the next read-only executor is a reviewed addition to this list rather than an ad hoc import.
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
const RUN_ASK = `${SRC}engine/run-ask.ts`;
const BUILDER = `${SRC}engine/deps-read-executor.ts`;
/** I71 (f): the access draft's reader (never asked) and writer (a person is asked). */
const ACCESS_BUILDER = `${SRC}engine/access-draft-executor.ts`;
const DEPS_AGENT_RE = /^packages\/gateway\/src\/agents\/(?:_lib\/deps-[\w.-]+|deps-update)\.ts$/;
/** The deps-watch pass (slice 8, W4): index only, so it may not name the reader's entry point either. */
const DEPS_WATCH_RE = /^packages\/gateway\/src\/agents\/_lib\/deps-watch[\w.-]*\.ts$/;
const TEST_FILE_RE = /\.test(?:-helpers)?\.ts$/;
/** Unlike `D45_FORBIDDEN_SEGMENT_RE`, `connectors/` is forbidden whole: a type-only import is refused too. */
const DEPS_WATCH_FORBIDDEN_SEGMENT_RE =
  /(?:^|\/)(?:chatops|connectors|egress|federation|share)(?:\/|$)/;
type Confined = { readonly rule: string; readonly allowed: (relPath: string) => boolean };
const inList = (rule: string, list: readonly string[]): Confined => ({
  rule,
  allowed: (p) => list.includes(p),
});
const TYPE_RULE = "deps-read-type-confined";
const WIRING_RULE = "deps-read-wiring-confined";
const INTERNALS = inList("run-ask-executor-internals-confined", [RUN_ASK, BUILDER, ACCESS_BUILDER]);
/** Each confined name, its rule and the files it may appear in (its definition included). */
const NAME_ALLOWED: ReadonlyMap<string, Confined> = new Map([
  ["DEPS_READ_ACTION_TYPE", inList(TYPE_RULE, [TYPE_FILE, DEPS_READER])],
  ["isDepsReadActionType", inList(TYPE_RULE, [TYPE_FILE, REGISTRY])],
  ["DEPS_READ_TOOL_ID", inList(TYPE_RULE, [TYPE_FILE, REGISTRY, DEPS_READER])],
  ["buildDepsReadExecutor", inList(WIRING_RULE, WIRING)],
  ["buildDepsReadHandle", inList(WIRING_RULE, WIRING)],
  ["createDepsReadExecutorSlot", inList(WIRING_RULE, WIRING)],
  ["DepsReadExecutorSlot", inList(WIRING_RULE, WIRING)],
  ["depsRead", inList(WIRING_RULE, WIRING)],
  [
    "readUpstreamIssues",
    {
      rule: "deps-read-entry-confined",
      allowed: (p) => DEPS_AGENT_RE.test(p) && !DEPS_WATCH_RE.test(p),
    },
  ],
  ["NEVER_ASKED_CONSENT", INTERNALS],
  ["newExecutorOnChannel", INTERNALS],
]);
const violates = (name: string, relPath: string): Confined | undefined => {
  const c = NAME_ALLOWED.get(name);
  return c === undefined || c.allowed(relPath) ? undefined : c;
};
const NAMES = [...NAME_ALLOWED.keys()].join("|");
const NAME_RE = new RegExp(`\\b(${NAMES})\\b`, "g");
// A literal element access (`ns["depsRead"]`) keeps its name inside a string, which the string-stripped scan blanks,
// so it is matched on the comment-free text: an expression end (identifier, `)` or `]`), then any non-null
// assertions (`!`) and an optional chain (`?.`), immediately before `[`; that `[` must survive string blanking (so one
// inside a string, or an array literal, is not one). A keyword that takes an expression (`return ["depsRead"]`) ends
// no expression, so the `[` after it opens an array literal; after a `.` (`holder.return[...]`) it is a property name.
const EXPR_KEYWORDS =
  "return|typeof|void|yield|await|case|in|of|delete|throw|new|else|do|instanceof|extends";
const BRACKET_RE = new RegExp(
  `(?<=[\\w$)\\]]\\s*(?:!\\s*)*(?:\\?\\.\\s*)?)(?<!(?:^|[^\\w$.])(?:${EXPR_KEYWORDS})\\s*(?:!\\s*)*)\\[\\s*["'\`](${NAMES})["'\`]\\s*\\]`,
  "g",
);
const ALLOWED_CONNECTOR_IMPORT_RE =
  /connectors\/(?:connector-writes\/before-select|lazy-mesh\/tool-map)\.ts$/;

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
    if (TEST_FILE_RE.test(f.relPath) || !f.relPath.startsWith(SRC)) continue;
    const commentFree = stripComments(f.contents);
    const code = stripStringLiterals(commentFree);
    if (f.relPath !== TYPE_FILE) {
      for (const m of commentFree.matchAll(SUFFIX_RE)) {
        add("deps-read-type-confined", f, commentFree, m.index);
      }
    }
    for (const m of code.matchAll(NAME_RE)) {
      const bad = violates(m[1] ?? "", f.relPath);
      if (bad !== undefined) add(bad.rule, f, code, m.index);
    }
    for (const m of commentFree.matchAll(BRACKET_RE)) {
      if (code[m.index] !== "[") continue;
      const bad = violates(m[1] ?? "", f.relPath);
      if (bad !== undefined) add(bad.rule, f, commentFree, m.index);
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
    ...checkConfinement(files, {
      inScope: (relPath) => !TEST_FILE_RE.test(relPath) && DEPS_WATCH_RE.test(relPath),
      forbiddenSegmentRe: DEPS_WATCH_FORBIDDEN_SEGMENT_RE,
      forbiddenImportRule: "deps-watch-forbidden-import",
      noNetworkRule: "deps-watch-no-network",
    }),
  );
  return out;
}
