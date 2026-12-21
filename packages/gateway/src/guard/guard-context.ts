import type { Database } from "bun:sqlite";
import { loadOwnDomains, type OwnDomains } from "./own-domains.ts";

/** What the fingerprinting needs at write time: the salt and who counts as the owner. */
export interface GuardContext {
  salt: Uint8Array;
  own: OwnDomains;
}

// Set once at boot and never cleared in production: a sync still indexing during shutdown keeps
// fingerprinting under it. Tests clear it themselves.
let context: GuardContext | undefined;
let ownInputs: { configured: readonly string[]; gitEmail: string | null } = {
  configured: [],
  gitEmail: null,
};

export function setGuardContext(ctx: GuardContext | undefined): void {
  context = ctx;
}

export function getGuardContext(): GuardContext | undefined {
  return context;
}

/** Remembers the configured domains and git email the boot used, so a new own address can reload them. */
export function rememberGuardOwnInputs(
  configured: readonly string[],
  gitEmail: string | null,
): void {
  ownInputs = { configured, gitEmail };
}

/**
 * Re-reads the recorded own addresses. Does nothing before boot has set a context. Items fingerprinted
 * before this are not touched here: the sync path follows it with `scheduleOwnAddressRefresh`.
 */
export function reloadGuardOwnDomains(db: Database): void {
  const current = context;
  if (current === undefined) return;
  context = {
    salt: current.salt,
    own: loadOwnDomains(db, ownInputs.configured, ownInputs.gitEmail),
  };
}
