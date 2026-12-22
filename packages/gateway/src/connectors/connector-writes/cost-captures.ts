// packages/gateway/src/connectors/connector-writes/cost-captures.ts
// The capture helpers the AWS, Azure, GCP and Vantage cost reversibility modules share: a before
// reader's value kept as JSON, or `none` when it cannot be restored through the tool, and read back.
// A value that reads `none` as JSON (`"none"`) is never the sentinel. Imports nothing from the row
// table.
import type { BeforeCaptures, ReversibilityDecl } from "./types.ts";

export type CostReversibilityEntry = {
  readonly decl: ReversibilityDecl;
  readonly captures?: BeforeCaptures;
};

/** A value that cannot be restored through the tool, or does not fit a capture. */
export const NONE = "none";
/** A captured value may be at most this long (the runner's `CAPTURE_VALUE_MAX`). */
const CAPTURE_MAX = 512;

/** `v` as a capture: its JSON, or `none` when absent or too long. */
export function keep(v: unknown): string {
  if (v === undefined) return NONE;
  const json = JSON.stringify(v);
  return json.length <= CAPTURE_MAX ? json : NONE;
}

/** A captured value back as JSON, or `undefined` for `none`, an absent key or bad JSON. */
export function restored(captured: Readonly<Record<string, string>>, key: string): unknown {
  const v = captured[key];
  if (v === undefined || v === NONE) return undefined;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return undefined;
  }
}

export const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The captured values of the fields `keys` the call set and changed: `{}` when it changed none of
 * them, `null` when one it set cannot be restored (there is no partial inverse). `sent` turns an
 * input value into the form its capture holds, for a field the two spell differently.
 */
export function restoreFields(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
  keys: readonly string[],
  sent: (key: string, value: unknown) => unknown = (_key, value) => value,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (input[key] === undefined) continue;
    const was = restored(captured, key);
    if (was === undefined) return null;
    if (!same(was, sent(key, input[key]))) out[key] = was;
  }
  return out;
}
