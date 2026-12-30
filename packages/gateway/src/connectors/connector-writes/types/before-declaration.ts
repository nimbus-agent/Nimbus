// Declaring what a row reads before it writes, and the checks on that declaration.

import { previewTemplateKeys } from "./preview-declaration.ts";
import type {
  BeforeStateGuard,
  BeforeStateRead,
  BeforeStateReader,
  ConnectorWriteRow,
} from "./row-types.ts";

/** At most this many before-state fields are shown; the rest are counted, never cut. */
export const BEFORE_STATE_MAX_FIELDS = 20;

/** The union of a reader's reads' `argKeys`, first read first, without repeats. */
export function beforeReaderArgKeys(reader: BeforeStateReader): readonly string[] {
  return [...new Set([...reader.argKeys, ...(reader.also?.argKeys ?? [])])];
}

/**
 * A frozen, null-prototype copy of `input` holding only `argKeys` (each own key present). The
 * runner hands `reader.args` this and nothing else, so a reader can never base its read on a key
 * it did not declare.
 */
export function pickBeforeReaderArgs(
  argKeys: readonly string[],
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const k of argKeys) {
    if (Object.hasOwn(input, k)) out[k] = input[k];
  }
  return Object.freeze(out);
}

/**
 * The structural problems with one read's `argKeys` (empty when none): at least one, no duplicate,
 * each a key the template names. `withBefore` throws on the first; `beforeReaderProblems` lists all.
 */
export function beforeReadArgKeyProblems(
  read: BeforeStateRead,
  named: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  if (read.argKeys.length === 0) out.push("needs at least one argKey");
  if (new Set(read.argKeys).size !== read.argKeys.length) out.push("has a duplicate argKey");
  for (const k of read.argKeys) {
    if (!named.has(k)) out.push(`argKey ${k} is not a key the preview names`);
  }
  return out;
}

/** The problem with a guard's fixed reason, if any: empty, or carrying a `{placeholder}`. */
export function beforeGuardReasonProblem(guard: BeforeStateGuard): string | undefined {
  if (typeof guard.reason !== "string" || guard.reason.trim() === "") {
    return "guard reason must be a non-empty fixed text";
  }
  if (/\{\w+\}/.test(guard.reason)) return "guard reason must not carry a {placeholder}";
  return undefined;
}

/** The problem with a reader's `pinAs`, if any: the owner would not see what is sent, or nothing fills it. */
function pinAsProblem(before: BeforeStateReader, named: ReadonlySet<string>): string | undefined {
  const field = before.pinAs;
  if (field === undefined) return undefined;
  if (before.pin === undefined) return "pinAs needs a pin";
  const reserved = ["", "mcpToolId", "input"].includes(field.trim());
  return reserved || named.has(field) ? "pinAs must name a field of its own" : undefined;
}

/**
 * A frozen copy of `r` carrying `before`. Structural checks only (no import of the read/write
 * classifiers, which import this table): the row has a typed preview, and each read (the first and
 * `also`) has at least one argKey, no duplicate, and every argKey is a key the template names; a
 * guard's reason is fixed text. The read-tool checks are `beforeReaderProblems`, run over every
 * row by its test.
 */
export function withBefore(r: ConnectorWriteRow, before: BeforeStateReader): ConnectorWriteRow {
  if (r.preview === undefined) {
    throw new Error(`connector write before reader: row ${r.toolId} needs a typed preview`);
  }
  const named = previewTemplateKeys(r.preview);
  const reads: ReadonlyArray<readonly [string, BeforeStateRead]> =
    before.also === undefined
      ? [["read", before]]
      : [
          ["read", before],
          ["also read", before.also],
        ];
  for (const [which, read] of reads) {
    const problem = beforeReadArgKeyProblems(read, named)[0];
    if (problem !== undefined) {
      throw new Error(`connector write before reader: row ${r.toolId} ${which} ${problem}`);
    }
  }
  const guardProblem =
    before.guard === undefined
      ? pinAsProblem(before, named)
      : (beforeGuardReasonProblem(before.guard) ?? pinAsProblem(before, named));
  if (guardProblem !== undefined) {
    throw new Error(`connector write before reader: row ${r.toolId} ${guardProblem}`);
  }
  return Object.freeze({ ...r, before });
}
