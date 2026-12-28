import { type RefObject, useEffect } from "react";
import type { HitlRequest } from "../../../ipc/types";

const DESTRUCTIVE_PATTERNS: readonly RegExp[] = [
  /\.delete$/,
  /\.destroy$/,
  /\.cancel$/,
  /\.stop$/,
  /\.rollback$/,
  /\.wipe$/,
  /\.purge$/,
  /\.format$/,
  /\.terminate$/,
  /\.drop$/,
  /\.prune$/,
  /^pipeline\./,
  /^k8s\./,
  /^kubernetes\./,
];

function isDestructive(action: string | undefined): boolean {
  if (!action) return false;
  return DESTRUCTIVE_PATTERNS.some((re) => re.test(action));
}

/**
 * Not destructive, but changes how the whole install behaves: focus starts on Reject so Enter
 * never approves a role pack the owner has not read.
 */
const FOCUS_REJECT: ReadonlySet<string> = new Set(["pack.install"]);

// Focus is placed imperatively, keyed on the action, NOT via the `autoFocus` attribute. React
// honours `autoFocus` only at mount, and this popup does not remount between queued requests —
// it re-renders with `pending[0]` replaced. So `autoFocus={!isDestructive(action)}` applied the
// deny-list to the FIRST request only: a safe request followed by a destructive one left focus
// sitting on Approve, which is exactly the keystroke the deny-list exists to prevent.
//
// A destructive action moves focus to Reject rather than merely declining to focus Approve.
// Leaving it where it was is the same failure one step removed.
export function usePopupFocus(
  head: HitlRequest | undefined,
  refs: {
    readonly approve: RefObject<HTMLButtonElement | null>;
    readonly reject: RefObject<HTMLButtonElement | null>;
    readonly confirm: RefObject<HTMLInputElement | null>;
  },
): void {
  const action = head?.actionType;
  const { approve: approveRef, reject: rejectRef, confirm: confirmRef } = refs;
  useEffect(() => {
    if (head === undefined) return;
    // A confirm field takes focus whatever the action type: the owner must read and type, and
    // Enter never approves (the Approve button is not reachable by a stray keystroke).
    if (head.confirmText !== undefined && head.confirmText !== "") {
      confirmRef.current?.focus();
      return;
    }
    // No `actionType` (an older installed gateway) means the type is unknown, and an unknown type
    // is not assumed safe: focus fails closed to Reject.
    const target =
      action === undefined || isDestructive(action) || FOCUS_REJECT.has(action)
        ? rejectRef.current
        : approveRef.current;
    target?.focus();
  }, [action, head, approveRef, rejectRef, confirmRef]);
}
