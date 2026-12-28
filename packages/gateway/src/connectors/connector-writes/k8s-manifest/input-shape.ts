// The context-name check that the input refusal, the confirm target and the kubeconfig reader make.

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
