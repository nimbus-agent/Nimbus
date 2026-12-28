// A stand-in coming back (customer-data guard, invariant I67): an agent or the model saw
// `<customer-email-2>` in place of a customer's address. Stand-ins are numbered per masked
// response, so one cannot be mapped back to its value, and it must never be sent literally. The
// executor refuses an outside-origin action carrying one (`runGateChecks`), and the shared door
// refusals refuse a model or agent-door connector write carrying one (`modelWriteRefusal`).
//
// A leaf: the pattern comes from `stand-in-format.ts`, the one place the masker's output form is
// defined, and nothing here reads the database.
import { STAND_IN_RE } from "./stand-in-format.ts";

/** The refusal for a payload that carries a stand-in; the owner reveals the record first. */
export const STAND_IN_REFUSAL =
  "contains a hidden customer value; ask the owner to run `nimbus guard reveal <item-id>`, then read the record again";

/**
 * True when any string inside `value` (a string itself, or any value or key of a nested array or
 * object, however deep) contains a stand-in. Shared and cyclic references are visited once. A value
 * that cannot be walked (a getter that throws) reads as containing one: fail closed.
 */
export function containsStandIn(value: unknown): boolean {
  try {
    return walkFindsStandIn(value);
  } catch {
    return true;
  }
}

function walkFindsStandIn(value: unknown): boolean {
  const seen = new Set<object>();
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === "string") {
      if (STAND_IN_RE.test(next)) return true;
    } else if (typeof next === "object" && next !== null && !seen.has(next)) {
      seen.add(next);
      if (queueChildren(next, pending)) return true;
    }
  }
  return false;
}

/** Queues the elements, or the values, of `node`; true when one of an object's keys is a stand-in. */
function queueChildren(node: object, pending: unknown[]): boolean {
  if (Array.isArray(node)) {
    // One push per element: a spread of a very large array would overflow the call stack.
    for (const inner of node) pending.push(inner);
    return false;
  }
  for (const [key, inner] of Object.entries(node)) {
    if (STAND_IN_RE.test(key)) return true;
    pending.push(inner);
  }
  return false;
}
