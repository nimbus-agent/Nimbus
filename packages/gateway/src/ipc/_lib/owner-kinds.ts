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

/**
 * The kinds that may set the owner's labels on the owner's own chat sessions (`session.setTitle`, `session.setPinned`,
 * Phase 8.5): `cli`, `ui` and `editor`. I63's one named write carve-out for `editor` (owner ruling 2026-12-06): a
 * title or a pin is the owner's own label, reaches no model, sends nothing off the machine and is undone by the same
 * method. A pin also keeps the session past the `[session] memory_ttl_hours` prune. Its own table, not
 * `OWNER_READ_BY_KIND`, so the read table never serves a write. TOTAL over `ClientKind`.
 */
export const SESSION_LABEL_BY_KIND: Readonly<Record<ClientKind, boolean>> = {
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

export function isSessionLabelKind(kind: ClientKind): boolean {
  return SESSION_LABEL_BY_KIND[kind];
}

/**
 * The kinds whose model turns are offered the `getAuditLog` agent tool (I63, Phase 8.5, owner ruling 2026-12-06):
 * `cli`, `ui` and `editor`, the kinds already served the audit reads. The tool hands the model the owner's recent
 * audit rows (redacted); an outside agent's turn (`mcp`), an undeclared one and the internal kinds are not offered
 * it. Its own table, not `OWNER_READ_BY_KIND`, because it decides what a model is given. TOTAL over `ClientKind`.
 */
export const AUDIT_LOG_TOOL_OFFER_BY_KIND: Readonly<Record<ClientKind, boolean>> = {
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
