import type { ClientKind } from "../server/client-kind.ts";

/**
 * The kinds that may WRITE the owner's state (incident updates, postmortem pushes, workflow
 * import, and the rest of the owner-only writes): `cli` and `ui`. `editor` is excluded on purpose:
 * the VS Code extension reads the owner's views and approves nothing. TOTAL over `ClientKind`, so
 * a new kind is a compile error here until someone decides. The kind is the connection's own
 * claim on the user-only socket, not proof (I63).
 */
export const OWNER_WRITE_BY_KIND: Readonly<Record<ClientKind, boolean>> = {
  cli: true,
  ui: true,
  editor: false,
  unknown: false,
  mcp: false,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};

/**
 * The kinds served the owner-only READS: `cli`, `ui` and `editor`. A read changes no stored state
 * the owner would notice and reaches no model or outside service (I63). TOTAL over `ClientKind`.
 */
export const OWNER_READ_BY_KIND: Readonly<Record<ClientKind, boolean>> = {
  cli: true,
  ui: true,
  editor: true,
  unknown: false,
  mcp: false,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};

export function isOwnerWriteKind(kind: ClientKind): boolean {
  return OWNER_WRITE_BY_KIND[kind];
}

export function isOwnerReadKind(kind: ClientKind): boolean {
  return OWNER_READ_BY_KIND[kind];
}
