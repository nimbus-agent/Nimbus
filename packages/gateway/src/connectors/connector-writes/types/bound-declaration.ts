// Declaring a bound write: the structural checks every prepare-and-bind declaration passes.

import { PREPARE_TOOL_IDS } from "../prepare-tools.ts";
import { beforeReadArgKeyProblems } from "./before-declaration.ts";
import { previewTemplateKeys } from "./preview-declaration.ts";
import type { BoundWrite, ConnectorWriteRow, PrepareSettle } from "./row-types.ts";

/**
 * The value keys each settler returns, which a settled row's `binds` must name exactly. The
 * Terraform settler returns its own moved plan path and its own hash; the CloudFormation settler
 * returns the change set's ARN; the Kubernetes settler returns the plan hash and the diff hash, both
 * computed by the gateway from the input it shows and the diff text it rendered (D3a).
 */
export const SETTLE_VALUE_KEYS: Readonly<Record<PrepareSettle, readonly string[]>> = Object.freeze({
  "iac-terraform": Object.freeze(["planFile", "planSha256"]),
  "iac-cfn": Object.freeze(["changeSetId"]),
  "k8s-manifest": Object.freeze(["planSha256", "diffSha256"]),
});

/** The structural problems of the settle tool a settled row names (or must not name). */
function settleToolProblems(
  r: ConnectorWriteRow,
  prepareTool: string,
  settle: string,
  settleTool: string | undefined,
  prepareToolIds: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  if (settle === "iac-cfn" || settle === "k8s-manifest") {
    if (settleTool !== undefined) out.push("takes no settle tool");
  } else if (settleTool === undefined) {
    out.push("needs a settle tool");
  } else {
    if (!prepareToolIds.has(settleTool)) out.push("settle tool is not a declared prepare tool");
    if (settleTool === r.toolId) out.push("settle tool is the write tool itself");
    if (settleTool === prepareTool) out.push("settle tool is the prepare tool itself");
  }
  return out;
}

/** The structural problems of a bound declaration's settle, settle tool and preflight tags (D2). */
function settleProblems(
  r: ConnectorWriteRow,
  bound: BoundWrite,
  prepareToolIds: ReadonlySet<string>,
): string[] {
  const { prepare, binds } = bound;
  const out: string[] = [];
  if (
    prepare.preflight !== undefined &&
    prepare.preflight !== "iac" &&
    prepare.preflight !== "kubernetes"
  ) {
    out.push('preflight must be "iac" or "kubernetes"');
  }
  const { settle, settleTool } = prepare;
  if (settle === undefined) {
    if (settleTool !== undefined) out.push("has a settle tool without a settle");
    return out;
  }
  if (!Object.hasOwn(SETTLE_VALUE_KEYS, settle)) return [...out, "settle is not a known settler"];
  // The confirm, channel and workdir-lock checks run in the preflight phase; a settled row without
  // the tag would skip them and run its child first.
  if (prepare.preflight === undefined) out.push("a settled row must declare preflight");
  // A settler and its preflight are one pair: the Kubernetes settler is reached only behind the
  // Kubernetes preflight (context, namespace, lock), and the iac settlers only behind the iac one.
  const wantPreflight = settle === "k8s-manifest" ? "kubernetes" : "iac";
  if (prepare.preflight !== undefined && prepare.preflight !== wantPreflight) {
    out.push(`settle ${settle} needs preflight "${wantPreflight}"`);
  }
  out.push(...settleToolProblems(r, prepare.tool, settle, settleTool, prepareToolIds));
  const expected = SETTLE_VALUE_KEYS[settle];
  const fields = binds.map((b) => b.field);
  if (fields.length !== expected.length || !expected.every((k) => fields.includes(k))) {
    out.push("bound fields must be exactly the settler's values");
  }
  return out;
}

/** The structural problems of a bound declaration (empty when none). */
export function boundWriteProblems(
  r: ConnectorWriteRow,
  bound: BoundWrite,
  prepareToolIds: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  if (r.preview === undefined) return ["needs a typed preview"];
  const named = previewTemplateKeys(r.preview);
  const { prepare, binds } = bound;
  if (!prepareToolIds.has(prepare.tool)) out.push("prepare tool is not a declared prepare tool");
  if (prepare.tool === r.toolId) out.push("prepare tool is the write tool itself");
  for (const p of beforeReadArgKeyProblems(prepare, named)) out.push(`prepare ${p}`);
  if (binds.length === 0) out.push("needs at least one bound field");
  if (new Set(binds.map((b) => b.field)).size !== binds.length)
    out.push("has a duplicate bound field");
  for (const b of binds) {
    if (b.field === "" || b.field === "mcpToolId")
      out.push(`bound field ${JSON.stringify(b.field)} is not allowed`);
    if (named.has(b.field)) out.push(`bound field ${b.field} is a key the preview names`);
  }
  const tail = [...prepareLimitProblems(prepare), ...settleProblems(r, bound, prepareToolIds)];
  return [...out, ...tail, ...diffFieldProblems(r.preview, prepare)];
}

/** Every prepare limit must be a positive integer. */
function prepareLimitProblems(prepare: BoundWrite["prepare"]): string[] {
  const out: string[] = [];
  for (const [name, n] of [
    ["budgetMs", prepare.budgetMs],
    ["maxInputBytes", prepare.maxInputBytes],
    ["maxReplyBytes", prepare.maxReplyBytes],
    ...(prepare.diff === undefined
      ? []
      : ([
          ["diff maxOldBytes", prepare.diff.maxOldBytes],
          ["diff maxDiffBytes", prepare.diff.maxDiffBytes],
        ] as const)),
  ] as const) {
    if (!Number.isInteger(n) || n <= 0) out.push(`prepare ${name} must be a positive integer`);
  }
  return out;
}

/** The preview's diff fields and the prepare read's diff must agree, each field an argKey. */
function diffFieldProblems(
  preview: NonNullable<ConnectorWriteRow["preview"]>,
  prepare: BoundWrite["prepare"],
): string[] {
  const out: string[] = [];
  const diffFields = preview.fields.filter((f) => f.kind === "diff");
  if (diffFields.length > 0 && prepare.diff === undefined) {
    out.push("has a diff field but the prepare read has no diff");
  }
  if (diffFields.length === 0 && prepare.diff !== undefined) {
    out.push("the prepare read has a diff but the preview has no diff field");
  }
  for (const f of diffFields) {
    if (!prepare.argKeys.includes(f.key)) out.push(`diff field ${f.key} is not a prepare argKey`);
  }
  return out;
}

/**
 * A frozen copy of `r` carrying `bound`. Throws at declaration on the first problem of
 * {@link boundWriteProblems}. `prepareToolIds` is the test seam (default: the production set,
 * which D42(c) says production code may never replace). That the prepare tool is not a connector
 * write id cannot be checked here (the registry imports this table): the dispatcher refuses it at
 * run time, and `prepare-tools.test.ts` and `rows.test.ts` pin it.
 */
export function withBound(
  r: ConnectorWriteRow,
  bound: BoundWrite,
  prepareToolIds: ReadonlySet<string> = PREPARE_TOOL_IDS,
): ConnectorWriteRow {
  const problem = boundWriteProblems(r, bound, prepareToolIds)[0];
  if (problem !== undefined) {
    throw new Error(`connector write bound: row ${r.toolId} ${problem}`);
  }
  return Object.freeze({ ...r, bound });
}
