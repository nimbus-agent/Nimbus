/** The wire shapes of `toolgen.list`, for a live tool and for a saved one. */

import type { SavedToolEnvelope } from "../../toolgen/toolgen-registry.ts";
import type { SavedToolRow } from "../../toolgen/toolgen-saved-repo.ts";
import { parseCanonicalArtifact } from "../../toolgen/toolgen-saved-store.ts";
import type { ToolgenEnvelope } from "../../toolgen/toolgen-types.ts";

/**
 * `ToolgenRegistry.forSession` unions in the SAVED collection, which is not a `ToolgenEnvelope` at
 * all -- it has no live `sessionId`/`scriptPath`/`approvedAt` (see `SavedToolEnvelope`'s docstring
 * for why those are not fabricated). This is the discriminator `toolgen.list` uses to pull the
 * EPHEMERAL half out of `forSession`'s union -- the SAVED half of the listing is built separately,
 * from `listSavedTools(db)` below, because that DB read is the only way to see a saved tool that
 * failed verification and is therefore absent from `registry.savedTools()` entirely (see
 * `toSavedListEntry`'s docstring).
 */
export function isEphemeralEnvelope(
  entry: ToolgenEnvelope | SavedToolEnvelope,
): entry is ToolgenEnvelope {
  return "sessionId" in entry;
}

/**
 * The `toolgen.list` wire shape for a live, ephemeral tool (I don't return `body`/`manifest`/
 * `scriptPath` here — those are plumbing, not a listing). The full artifact the owner approved is
 * `toolgen.approvalRequest`'s payload, not this one.
 *
 * `saved`/`needsCredentials`/`disabledReason` are fixed values, not fields read off the envelope:
 * an EPHEMERAL tool is by definition not saved, its credentials were bound live at create time (an
 * ephemeral tool that lost its binding would simply fail its next request, never sit around
 * "needing" one -- there is no restart in between), and it has no `generated_tool` row to carry a
 * `disabledReason` at all.
 */
export function toListEntry(envelope: ToolgenEnvelope): Record<string, unknown> {
  return {
    toolId: envelope.artifact.toolId,
    toolName: envelope.artifact.toolName,
    description: envelope.artifact.description,
    approvedHosts: envelope.artifact.approvedHosts,
    credentialHosts: envelope.artifact.credentialHosts,
    sessionId: envelope.sessionId,
    approvedAt: envelope.approvedAt,
    saved: false,
    needsCredentials: false,
    disabledReason: null,
  };
}

/**
 * The `toolgen.list` wire shape for a SAVED (persisted) tool -- built from the `generated_tool` DB
 * row, not from `registry.savedTools()` alone, because that registry collection holds ONLY tools
 * that verified cleanly at load (`loadSavedToolsIntoRegistry`'s docstring: a tool that fails
 * verification is "absent from the registry entirely, never registered as a tool that then errors
 * when the model tries to call it"). That is the right call for the MODEL-facing surface
 * (`buildGeneratedTools`) and the wrong one for `nimbus tool list`: an owner who saved a tool and
 * comes back to a `signature_mismatch` row deserves to see it, with a reason, not silence. Every
 * `generated_tool` row is therefore listed here, healthy or not.
 *
 * For a HEALTHY row (present in `healthyById`), every field comes from the verified, in-memory
 * artifact -- the same source `buildGeneratedTools` reads from.
 *
 * For a row with no healthy match, `approvedHosts`/`credentialHosts` fall back to a best-effort,
 * UNVERIFIED parse of the row's cached `artifact_json` column, for DISPLAY only. This never
 * touches the on-disk `saved/<toolId>/artifact.json` file `readVerifiedSavedTool` guards (D29(d))
 * -- it reads a plain SQLite column already loaded by `listSavedTools`, which this module's own
 * comments describe as "a health-report CACHE for `nimbus tool list`, never an authority a loader
 * or a spawn may rely on" (`toolgen-saved-spawn.ts`). A row whose JSON does not even parse against
 * this build's shape shows empty host lists rather than throwing -- the row is disabled either
 * way, and a broken listing helper must not stop `nimbus tool list` from working for every OTHER
 * tool.
 */
export function toSavedListEntry(
  row: SavedToolRow,
  healthyById: ReadonlyMap<string, SavedToolEnvelope>,
): Record<string, unknown> {
  const healthy = healthyById.get(row.toolId);
  if (healthy !== undefined) {
    return {
      toolId: row.toolId,
      toolName: healthy.artifact.toolName,
      description: healthy.artifact.description,
      approvedHosts: healthy.artifact.approvedHosts,
      credentialHosts: healthy.artifact.credentialHosts,
      approvedAt: row.approvedAt,
      saved: true,
      needsCredentials: healthy.needsCredentials,
      disabledReason: null,
    };
  }
  const parsed = parseCanonicalArtifact(row.artifactJson);
  return {
    toolId: row.toolId,
    toolName: row.toolName,
    description: row.description,
    approvedHosts: parsed?.approvedHosts ?? [],
    credentialHosts: parsed?.credentialHosts ?? [],
    approvedAt: row.approvedAt,
    saved: true,
    needsCredentials: (parsed?.credentialHosts.length ?? 0) > 0,
    disabledReason: row.disabledReason,
  };
}
