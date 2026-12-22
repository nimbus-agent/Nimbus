/** `toolgen.revoke`: every drop that withdraws a generated tool, each attempted even when one fails. */

import { deleteSavedTool, listSavedTools } from "../../toolgen/toolgen-saved-repo.ts";
import type { ToolgenRpcCtx } from "./context.ts";

/**
 * The WITHDRAWAL PATH for both kinds of generated tool — and, for a SAVED one, the withdrawal
 * path for a STANDING approval (I40). The save prompt tells the owner in as many words that the
 * tool "will run, unattended, in every future gateway session until you `nimbus tool revoke`
 * it", so this handler is the sentence that obtains that consent. It must be true.
 *
 * It was not. Revoke used to drop only the EPHEMERAL halves — `registry.revoke` touches the
 * registry's `#byId` map, and `removeScript` touches `toolgen/ephemeral/<toolId>` — leaving the
 * `generated_tool` row and the `saved/<toolId>` directory intact, so the tool stayed in `#saved`
 * for the rest of the session and the next boot reconciled it healthy and loaded it straight
 * back in. There was no way to withdraw a standing approval at all.
 *
 * FIVE drops, in this order, all idempotent, all attempted unconditionally rather than probed
 * for first (revoking a tool that is saved-only, ephemeral-only, or both must behave the same):
 *
 * 1. `registry.revoke` — the live child process, if this session has one. Closes it.
 * 2. `registry.unregisterSaved` — the in-memory saved entry, so the tool stops being offered to
 *    the model and to `nimbus tool list` THIS session, without waiting for a restart.
 * 3. `deleteSavedTool` — the `generated_tool` row. This goes FIRST of the two durable drops on
 *    purpose: the row is the root of existence (`toolgen-saved-repo.ts`), so a crash between
 *    steps 3 and 4 leaves a directory with no row — precisely the orphan state boot
 *    reconciliation already sweeps (`toolgen-boot-reconcile.ts`, which never ADOPTS a signed
 *    directory, because a valid signature proves an artifact was approved ONCE, not that it is
 *    approved NOW). Reversing the order would leave a row with no artifact, which reconciliation
 *    would report as `artifact_missing` and keep forever.
 * 4. `removeSavedDir` — `saved/<toolId>`: body, artifact and signature together.
 * 5. `removeScript` + `revokeCredentialsForTool` — the ephemeral script and every
 *    `toolgen.<toolId>.*` Vault credential (never the signing keypair; see `assertCallerToolId`).
 *
 * "All attempted unconditionally" is a structural claim, not a hope, and a sequential `await`
 * chain did not deliver it: a rejection from ANY drop stranded every drop after it. The
 * consequence was worst at exactly the point the ordering above is designed around — a
 * `removeSavedDir` rejection (a locked `saved/<toolId>/index.ts` on Windows) arrives AFTER the
 * `generated_tool` row is already deleted, so the tool's `toolgen.<toolId>.*` Vault credentials
 * survived a revoke the owner believes completed, with no row left to show anything is
 * outstanding. Each drop is therefore attempted in its own try/catch, failures are collected,
 * and the FIRST is re-thrown once every drop has had its turn (the first is the diagnosis; a
 * keychain or filesystem fault makes the later ones echoes of it). The error is re-thrown with
 * its identity intact — never wrapped into a string — so a caller can still branch on a
 * `ToolgenError`'s `.code`.
 *
 * Re-thrown, never swallowed: the owner asked for a withdrawal, and reporting success on a
 * withdrawal that did not complete would be a worse defect than the one this ordering fixes.
 *
 * `revoked: true` is unconditional and says only that the withdrawal ran to completion, not that
 * anything was found — an idempotent second revoke is a success, not a lie. `savedRemoved`
 * discloses whether the SAVED half was actually present, which is the part an owner withdrawing
 * a standing approval cares about. Both are returned ONLY on the path where every drop
 * succeeded, which is what keeps `savedRemoved: true` from ever describing a directory that is
 * still on disk.
 */
export async function withdrawTool(
  ctx: ToolgenRpcCtx,
  toolId: string,
): Promise<{ revoked: boolean; savedRemoved: boolean }> {
  let firstError: unknown;
  let failed = false;
  // Takes a `void | Promise<void>` step so the SYNCHRONOUS drops (the registry eviction, the row
  // read, the row delete -- `SQLITE_BUSY` from a concurrent process is the realistic throw) are
  // isolated by the same construct as the asynchronous ones, rather than a second, subtly
  // different one alongside it.
  const drop = async (step: () => void | Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (err) {
      if (!failed) {
        failed = true;
        firstError = err;
      }
    }
  };

  await drop(() => ctx.gateDeps.registry.revoke(toolId));
  let wasLoadedSaved = false;
  await drop(() => {
    wasLoadedSaved = ctx.gateDeps.registry.unregisterSaved(toolId);
  });
  // Read before the delete, so the disclosure covers a saved tool that is on disk but was NOT
  // loaded into the registry this boot (it failed verification and was skipped) -- exactly the
  // tool an owner is most likely to be revoking.
  let hadSavedRow = false;
  await drop(() => {
    hadSavedRow = listSavedTools(ctx.gateDeps.db).some((r) => r.toolId === toolId);
  });
  await drop(() => deleteSavedTool(ctx.gateDeps.db, toolId));
  await drop(() => ctx.removeSavedDir(toolId));
  await drop(() => ctx.removeScript(toolId));
  await drop(() => ctx.revokeCredentialsForTool(toolId));

  if (failed) throw firstError;
  return { revoked: true, savedRemoved: wasLoadedSaved || hadSavedRow };
}
