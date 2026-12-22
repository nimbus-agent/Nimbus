// The shape checks of an apply's input that both the input refusal and the confirm target make.

import { isConfirmChar } from "../confirm-template.ts";
import { K8S_LIMITS } from "../k8s-limits.ts";

/** Whether `s` is a context name an owner can approve and type (see {@link K8S_LIMITS.maxContextChars}). */
export function isPlainContext(s: unknown): s is string {
  if (typeof s !== "string" || s === "" || [...s].length > K8S_LIMITS.maxContextChars) return false;
  if (s.startsWith("-")) return false;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0x20 || !isConfirmChar(cp)) return false;
  }
  return true;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
