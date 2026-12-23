/** Reading fields of a reply whose shape is not trusted. */
import { AnswerGap, GAPS } from "./gaps.ts";

export type Json = Readonly<Record<string, unknown>>;

export const isJson = (v: unknown): v is Json =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export const objects = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isJson) : []);

/** The objects of a list an answer must have: without one it says nothing, which is not "none". */
export function listed(v: unknown, from: string): Json[] {
  if (!Array.isArray(v)) throw new AnswerGap(GAPS.unreadable(from));
  return objects(v);
}

const TEXT_MAX = 500;

/** A non-empty string, cut at 500 characters, or null. */
export function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.slice(0, TEXT_MAX) : null;
}

export function field(v: unknown, ...path: readonly string[]): unknown {
  let at = v;
  for (const key of path) at = isJson(at) ? at[key] : undefined;
  return at;
}
