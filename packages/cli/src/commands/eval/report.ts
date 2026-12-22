/** How `nimbus eval` reads the role's document and prints a score or a failure. */

import {
  type EvalReport,
  type EvalRoleDocument,
  parseEvalRoleDocument,
} from "@nimbus-dev/registry-format";
import { stripControlChars } from "../../lib/strip-control-chars.ts";
import { evalFailureDocument } from "../eval-installed.ts";
import { EVAL_ROLE_STDOUT_MAX_BYTES } from "./role-spawn.ts";
import type { EvalCliDeps, EvalSpawnResult } from "./types.ts";

/** Every string in a rendered report came from the extension or the gateway: strip it. */
const clean = stripControlChars;

export function renderReport(subject: {
  id: string;
  version: string;
  report: EvalReport;
}): string[] {
  const { report } = subject;
  const lines: string[] = [`${clean(subject.id)} ${clean(subject.version)}`];
  const bySuite = new Map<string, { passed: number; total: number }>();
  for (const r of report.results) {
    const t = bySuite.get(r.suite) ?? { passed: 0, total: 0 };
    t.total += 1;
    if (r.pass) t.passed += 1;
    bySuite.set(r.suite, t);
  }
  for (const [suite, t] of bySuite) lines.push(`${clean(suite)}: ${t.passed}/${t.total}`);
  for (const r of report.results) {
    if (!r.pass)
      lines.push(`  FAIL ${clean(r.suite)} ${clean(r.case)}: ${clean(r.reason ?? "failed")}`);
  }
  lines.push(
    `score ${report.score}/100 (${report.passed} of ${report.cases} cases)`,
    "measured locally; a registry's published score is measured by its CI",
  );
  return lines;
}

/** A failure the CLI itself detected (no role document to print). */
type EvalCliErrorCode =
  | "ERR_EVAL_LAUNCH"
  | "ERR_EVAL_WALL_CLOCK"
  | "ERR_EVAL_OUTPUT_TOO_LARGE"
  | "ERR_EVAL_NO_DOCUMENT"
  | "ERR_EVAL_IPC"
  | "ERR_EVAL_BAD_RESPONSE"
  | "ERR_EVAL_RECORD_REFUSED"
  | "ERR_EVAL_RECORD_WRITE"
  | "ERR_EXTENSION_EVAL_NOT_APPROVED";

type RoleOutcome<D = EvalRoleDocument> =
  | { kind: "document"; doc: D; text: string }
  | { kind: "failure"; code: EvalCliErrorCode; message: string };

function noDocumentMessage(code: number | null): string {
  if (code === 0 || code === null) return "the eval role printed no valid document";
  return `the eval role exited ${code} without a document`;
}

export function interpretRoleResult<D = EvalRoleDocument>(
  res: EvalSpawnResult,
  parse: (text: string) => D | null = parseEvalRoleDocument as (text: string) => D | null,
): RoleOutcome<D> {
  if (res.timedOut) {
    return {
      kind: "failure",
      code: "ERR_EVAL_WALL_CLOCK",
      message: "the eval run exceeded its 12 minute wall-clock limit",
    };
  }
  if (res.stdout.byteLength > EVAL_ROLE_STDOUT_MAX_BYTES) {
    return {
      kind: "failure",
      code: "ERR_EVAL_OUTPUT_TOO_LARGE",
      message: "the eval output was too large",
    };
  }
  const text = new TextDecoder().decode(res.stdout).trim();
  const doc = parse(text);
  if (doc === null) {
    return { kind: "failure", code: "ERR_EVAL_NO_DOCUMENT", message: noDocumentMessage(res.code) };
  }
  return { kind: "document", doc, text };
}

/**
 * Report an eval error and return 2. With `--json` the error is a JSON document on stdout (the
 * role's own, verbatim, when it wrote one: JSON escaping already keeps it on one line); otherwise
 * prose on stderr, control characters stripped, since the code and message can come from an
 * extension, a registry or the gateway. The child's stderr tail goes to stderr either way, each
 * of its lines stripped the same way.
 */
export function reportFailure(
  d: EvalCliDeps,
  json: boolean,
  failure: { prose: string; document: string },
  tail: string,
): number {
  if (json) d.log(failure.document);
  else d.err(`eval failed: ${clean(failure.prose)}`);
  if (tail.length > 0) d.err(tail.split("\n").map(clean).join("\n"));
  return 2;
}

export function cliFailure(
  code: EvalCliErrorCode,
  message: string,
): { prose: string; document: string } {
  return { prose: message, document: evalFailureDocument(code, message) };
}
