import type { ClientKind } from "../ipc/server/client-kind.ts";
import { CaptureError } from "./capture-types.ts";

export type CaptureRole = "submit" | "owner" | "refuse";

/**
 * TOTAL over `ClientKind` on purpose: a new kind is a compile error here (the
 * `USER_MCP_OFFER_BY_KIND` precedent). `unknown` is the plain CLI, which connects undeclared, so
 * it is `owner`. That is not a weakening: `cli` is itself declarable, so the trust boundary is
 * socket access, as for `vault.set`. What this table DOES guarantee is that a connection that
 * declared `mcp` (first declaration wins) can never reach an owner method.
 */
export const CAPTURE_ROLE_BY_KIND: Readonly<Record<ClientKind, CaptureRole>> = {
  mcp: "submit",
  cli: "owner",
  ui: "owner",
  // `unknown` is `owner` today; approving actions is cut separately, in the action branches (I63).
  editor: "owner",
  unknown: "owner",
  http: "refuse",
  chatops: "refuse",
  fleet: "refuse",
  push: "refuse",
};

/**
 * Which connection kinds may use `approvals.*` (agent door AD2, D-AD-16). TOTAL over `ClientKind`,
 * like the table above: a new kind is a compile error. Narrower than `owner` on purpose: an
 * undeclared `unknown` connection still reaches `captures.*` (so a script or an older client keeps
 * working) but cannot approve, because the approval path asks a person and only a `cli` or `ui`
 * connection says it has one. The kind is the connection's own claim (spec § 12), not proof.
 */
export const APPROVER_BY_KIND: Readonly<Record<ClientKind, boolean>> = {
  mcp: false,
  cli: true,
  ui: true,
  // The product rule: the editor shows proposals read-only; approval stays at the terminal (I63).
  editor: false,
  unknown: false,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};

/**
 * Which connection kinds may READ the `approvals.*` queue (`approvals.list`, `approvals.get`). TOTAL
 * over `ClientKind`. Wider than `APPROVER_BY_KIND` by exactly `editor`: the editor shows agent
 * proposals read-only, and approving or declining stays at the terminal or the desktop (I63).
 */
export const APPROVAL_READ_BY_KIND: Readonly<Record<ClientKind, boolean>> = {
  mcp: false,
  cli: true,
  ui: true,
  editor: true,
  unknown: false,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};

/**
 * Which connection kinds may accept or reject an ACTION capture through `captures.*` (the act door,
 * I28). TOTAL over `ClientKind`: the `owner` rows of `CAPTURE_ROLE_BY_KIND` except `editor`, which
 * keeps the owner role for notes but approves nothing (I63). `unknown` stays true: I28's stated
 * bound, unchanged by the editor slice.
 */
export const ACTION_DECIDER_BY_KIND: Readonly<Record<ClientKind, boolean>> = {
  mcp: false,
  cli: true,
  ui: true,
  editor: false,
  unknown: true,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};

/** The kind check on an ACTION row's accept or reject, before any claim or state change (I63). */
export function requireActionDecider(caller: { readonly kind: ClientKind }): void {
  if (!ACTION_DECIDER_BY_KIND[caller.kind]) {
    throw new CaptureError(
      "ERR_CAPTURE_FORBIDDEN_CLIENT",
      "accepting or rejecting a proposed action needs a connection that declared cli or ui",
    );
  }
}
