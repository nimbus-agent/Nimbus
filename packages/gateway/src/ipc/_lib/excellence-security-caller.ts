// Phase 12 slice 9, owner ruling X1 (2026-12-21): who may see the `security` lane of `agents.excellence`.
// `agents.excellence` is served on the socket, HTTP, MCP and ChatOps, and its synthesis may use a remote
// model, while `agents.security` (a map of the owner's exploitable weaknesses) is local-only. So the
// lane's counts go only to the owner's local CLI. This one predicate is the only door: the excellence
// handler fills the lane only when it holds (and the brief's runner is local-only), and the socket
// dispatcher uses it to keep that brief off every other session (X1b) and off a remote model (X2).
// `ui` is admitted on purpose: the desktop app has no excellence view today and `agents.excellence` is
// not on the Tauri allowlist, so a future desktop view needs only that I7 allowlist change, not a change
// to this gate.

import type { ClientKind } from "../server/client-kind.ts";
import { isOwnerWriteKind } from "./owner-kinds.ts";

/**
 * True only for a server-derived caller of an owner-write kind (`cli`, `ui`). A missing caller (HTTP's
 * and ChatOps' own runners pass their kind; tests and embedded callers pass none) is refused, and so is
 * every other kind (`mcp`, `http`, `chatops`, `fleet`, `editor`, `push`, `unknown`).
 */
export function excellenceSecurityAllowed(
  caller: { readonly kind: ClientKind } | undefined,
): boolean {
  return caller !== undefined && isOwnerWriteKind(caller.kind);
}

/**
 * True when this socket call is an `agents.excellence` brief whose security lane will be filled: its
 * notifications go to the calling session only, and its synthesis stays on a local model.
 */
export function excellenceCarriesSecurity(
  method: string,
  caller: { readonly kind: ClientKind } | undefined,
): boolean {
  return method === "agents.excellence" && excellenceSecurityAllowed(caller);
}
