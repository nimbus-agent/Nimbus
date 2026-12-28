/** The state one model build shares: the document, its warnings and the `$ref` expansion budget. */

import { MAX_REF_DEPTH, type Obj, type RefBudget, resolveRefs } from "../refs.ts";

// ---------------------------------------------------------------------------------------------
// Shared state
// ---------------------------------------------------------------------------------------------

/** Total `$ref` expansion allowed across one model build. */
export const MAX_DOCUMENT_NODES = 1_000_000;
/** Cut-reference warnings listed one by one before the rest are summarised. */
export const MAX_CUT_WARNINGS = 100;

export interface Context {
  readonly doc: Obj;
  readonly warnings: string[];
  readonly seenWarnings: Set<string>;
  readonly budget: RefBudget;
  sawUsableServer: boolean;
  cuts: number;
}

export function warn(ctx: Context, message: string): void {
  if (ctx.seenWarnings.has(message)) return;
  ctx.seenWarnings.add(message);
  ctx.warnings.push(message);
}

/** `resolveRefs` with each cut reported as a warning naming `label`. */
export function resolveIn(ctx: Context, node: unknown, label: string): unknown {
  return resolveRefs(
    node,
    ctx.doc,
    0,
    (ref) => {
      ctx.cuts += 1;
      if (ctx.cuts > MAX_CUT_WARNINGS) return;
      ctx.warnings.push(
        `${label}: $ref ${ref} nests more than ${MAX_REF_DEPTH} deep (a cycle?); cut to {}`,
      );
    },
    ctx.budget,
    () =>
      warn(ctx, `${label}: a "__proto__" property was dropped (a bundled build cannot carry it)`),
  );
}

export function summariseCuts(ctx: Context): void {
  const more = ctx.cuts - MAX_CUT_WARNINGS;
  if (more > 0) ctx.warnings.push(`… and ${more} more cut references`);
}

export class SkipOperation extends Error {}
