import type { Database } from "bun:sqlite";
import { loadOwnDomains, type OwnDomains } from "./own-domains.ts";

/** What the fingerprinting needs at write time: the salt and who counts as the owner. */
export interface GuardContext {
  salt: Uint8Array;
  own: OwnDomains;
}

let context: GuardContext | undefined;
// True once a context was ever set: a refresh with none after that means shutdown, not a test process.
let everSet = false;
let ownInputs: { configured: readonly string[]; gitEmail: string | null } = {
  configured: [],
  gitEmail: null,
};

export function setGuardContext(ctx: GuardContext | undefined): void {
  context = ctx;
  if (ctx !== undefined) everSet = true;
}

/** True when a context was set earlier in this process and has since been cleared. */
export function guardContextWasCleared(): boolean {
  return everSet && context === undefined;
}

/** Clears the ever-set memory. For tests only. */
export function resetGuardContextMemoryForTests(): void {
  everSet = false;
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
 * Re-reads the recorded own addresses. Items fingerprinted before this stay as they are until a rebuild.
 * Does nothing before boot has set a context.
 */
export function reloadGuardOwnDomains(db: Database): void {
  const current = context;
  if (current === undefined) return;
  context = {
    salt: current.salt,
    own: loadOwnDomains(db, ownInputs.configured, ownInputs.gitEmail),
  };
}
