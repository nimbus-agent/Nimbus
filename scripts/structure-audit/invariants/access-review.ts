// D57 (Phase 12 Wave 4, invariant I71): the access review only reads AWS, and keeps its doors.
//   `access-aws-command`: an `iam` command, or one of the four verbs, is written in `access/aws-iam.ts` only
//       (`sts get-caller-identity` also in the cost reader), and that file runs the four and no other.
//   `access-writer`: the seven tables are written in `access/store.ts` only.
//   `access-erase`: both ways a connector's data goes away call the one erasure function.
//   `access-rules-pure`: the modules that decide what is unused, read the rows, watch and build the brief reach no network and no connector.
//   `access-pack`: a role pack cannot set `[access_review]`.
//   `access-draft`: the draft's executors are built in `engine/access-draft-executor.ts`, bound by `gateway-main.ts`
//       with a coordinator that takes a person's answer only, and reach the owner's command through one IPC door; its
//       read type is built by `access/draft.ts` alone.
// Stated bound: a text scan; a command word built at run time evades it. The I71 tests prove the behaviour.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

const G = "packages/gateway/src/";
const AWS = `${G}access/aws-iam.ts`;
const COST = `${G}connectors/aws-cost-explorer.ts`;
const STORE = `${G}access/store.ts`;
const PURE = new Set([
  `${G}access/unused.ts`,
  `${G}access/read.ts`,
  `${G}access/types.ts`,
  `${G}access/watch.ts`,
  `${G}access/draft-plan.ts`,
]);
/** Reads and edits Terraform text; nothing else. */
const TERRAFORM = /^packages\/gateway\/src\/access\/terraform\/[\w-]+\.ts$/;
/** The brief too: it is handed what `read.ts` read. */
const BRIEF =
  /^packages\/gateway\/src\/agents\/(?:access-review|_lib\/access-review-[\w-]+|_lib\/render\/access-review)\.ts$/;
const ERASERS = [`${G}commands/data-delete.ts`, `${G}index/item-store.ts`];
const PACK = `${G}config/pack-settable.ts`;

const VERBS = new Set([
  "sts get-caller-identity",
  "iam get-account-authorization-details",
  "iam generate-service-last-accessed-details",
  "iam get-service-last-accessed-details",
]);
const IAM_COMMAND =
  /["'`]iam["'`]\s*,|(?:get-account-authorization|(?:generate|get)-service-last-accessed)-details/g;
const IDENTITY = /["'`]get-caller-identity["'`]/g;
const COMMAND = /["'`](iam|sts)["'`]\s*,\s*(?:["'`]([\w-]+)["'`])?/g;
const TABLE = "access_(?:run|principal|policy|attachment|entry|subject|use)";
const WRITE = new RegExp(
  String.raw`(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?|REPLACE\s+INTO)\s+${TABLE}\b`,
  "gi",
);
const REACHES_OUT =
  /["'](?:\.\.\/)+(?:connectors|egress|chatops|federation|share)\/[^"']*["']|(?<![.\w])(?:fetch|Bun\.fetch|connectorFetch|spawnCapture|awsCliJson)\s*\(|["'](?:node:)?(?:https?|http2|net|tls|dgram|child_process)["']/g;

const EXECUTOR = `${G}engine/access-draft-executor.ts`;
const MAIN = `${G}gateway-main.ts`;
const RPC = `${G}ipc/access-rpc.ts`;
const TYPE = `${G}engine/access-read.ts`;
const DRAFT = `${G}access/draft.ts`;
/** Each name of the draft, and the files it may be in. */
const DRAFT_NAMES: readonly (readonly [RegExp, ReadonlySet<string>])[] = [
  [/\bbuildAccessDraftHandle\b/g, new Set([EXECUTOR, MAIN])],
  [/\bACCESS_READ_ACTION_TYPE\b|["'`]github\.access\.read["'`]/g, new Set([TYPE, DRAFT])],
  [/\bdraftAccess\b/g, new Set([DRAFT, RPC])],
];
const HUMAN_ONLY = /humanConsent:\s*\((\w+)\)\s*=>\s*humanOnlyConsent\([\w.]+,\s*\1\)/;

const isTest = (path: string): boolean =>
  /\.(?:test|test-helpers)\.ts$/.test(path) || path.includes("/testing/");

function at(file: FileEntry, code: string, rule: string, m: RegExpExecArray): Violation {
  return {
    rule,
    file: file.relPath,
    line: code.slice(0, m.index).split("\n").length,
    snippet: m[0],
  };
}

function inFile(file: FileEntry): Violation[] {
  const path = file.relPath;
  const code = stripComments(file.contents);
  const found = (rule: string, pattern: RegExp): Violation[] =>
    [...code.matchAll(pattern)].map((m) => at(file, code, rule, m));
  const out: Violation[] = [];
  if (path === AWS) {
    const others = [...code.matchAll(COMMAND)].filter(
      (m) => !VERBS.has(`${m[1] ?? ""} ${m[2] ?? ""}`),
    );
    out.push(...others.map((m) => at(file, code, "access-aws-command", m)));
  } else {
    out.push(...found("access-aws-command", IAM_COMMAND));
    if (path !== COST) out.push(...found("access-aws-command", IDENTITY));
  }
  if (path !== STORE) out.push(...found("access-writer", WRITE));
  if (PURE.has(path) || BRIEF.test(path) || TERRAFORM.test(path))
    out.push(...found("access-rules-pure", REACHES_OUT));
  for (const [name, allowed] of DRAFT_NAMES) {
    if (!allowed.has(path)) out.push(...found("access-draft", name));
  }
  if (path === MAIN && code.includes("buildAccessDraftHandle(") && !HUMAN_ONLY.test(code)) {
    out.push(...found("access-draft", /\bbuildAccessDraftHandle\(/g));
  }
  if (path === PACK) out.push(...found("access-pack", /access_review/g));
  return out;
}

export function checkAccessReview(files: readonly FileEntry[]): Violation[] {
  const scanned = files.filter((f) => f.relPath.startsWith(G) && !isTest(f.relPath));
  const source = new Map(scanned.map((f) => [f.relPath, stripComments(f.contents)]));
  const silent = ERASERS.filter(
    (file) => !(source.get(file) ?? "").includes("eraseAccessReviewForService("),
  );
  return [
    ...scanned.flatMap(inFile),
    ...silent.map((file) => ({
      rule: "access-erase",
      file,
      line: 1,
      snippet: "eraseAccessReviewForService( is not called",
    })),
  ];
}
