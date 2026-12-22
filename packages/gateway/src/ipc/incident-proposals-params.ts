import type { ClientKind } from "./server/client-kind.ts";

/** How an `incident.proposals` call lists: whether it stores what it derives, and whether it revives. */
export type ProposalsMode = { readonly store: boolean; readonly revive: boolean };

/**
 * Reads `incident.proposals`' optional `revive` and `store`, or returns the `-32602` message.
 *
 * `revive`: absent means "as the caller kind allows"; only `false` is accepted. Only the owner's terminal
 * listing revives a denied or expired proposal; the desktop's read does not, and a terminal caller can opt
 * out with `revive: false` (the CLI's `--dry-run`).
 *
 * `store` (owner ruling 2026-12-21): a boolean when present; `false` lists without storing anything. An
 * `editor` connection never stores, whatever it passes (I63: the editor writes nothing).
 */
export function proposalsMode(
  p: Record<string, unknown>,
  kind: ClientKind,
): ProposalsMode | string {
  const revive = p["revive"];
  if (revive !== undefined && revive !== false)
    return "incident.proposals: revive may only be false";
  const store = p["store"];
  if (store !== undefined && typeof store !== "boolean") {
    return "incident.proposals: store must be a boolean";
  }
  return {
    store: kind !== "editor" && store !== false,
    revive: kind === "cli" && revive === undefined,
  };
}
