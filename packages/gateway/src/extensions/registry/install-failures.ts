/** How a failed registry install or update dependency is reported. */

import { RegistryError } from "@nimbus-dev/registry-format";
import { ExtensionInstallNotApprovedError, rollbackFailuresOf } from "../install-from-local.ts";
import { TrustBlockError } from "../trust/trust-blocks.ts";
import { FETCH_FAILURE_CODES } from "./registry-fetch.ts";
/**
 * What a failed local install is reported as: a registry, approval or trust-block error as it is;
 * anything else as `ERR_REGISTRY_INSTALL_REFUSED`. The refusal code changes; what the plan
 * rollback could not undo is carried over unchanged.
 */
export function registryInstallFailure(e: unknown): unknown {
  if (
    e instanceof RegistryError ||
    e instanceof ExtensionInstallNotApprovedError ||
    e instanceof TrustBlockError
  ) {
    return e;
  }
  const failures = rollbackFailuresOf(e);
  return Object.assign(
    new RegistryError("ERR_REGISTRY_INSTALL_REFUSED", e instanceof Error ? e.message : String(e)),
    { cause: e },
    failures.length === 0 ? {} : { rollbackFailures: failures },
  );
}

/** `<phase>: <message>`, keeping the rollback failures the plan installer attached. */
export function phasedError(phase: string, e: unknown): Error {
  const out = new Error(`${phase}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  const failures = rollbackFailuresOf(e);
  if (failures.length > 0) Object.assign(out, { rollbackFailures: failures });
  return out;
}

/** The audit phase of a failed dependency install (as the root's re-verification classifies it). */
export function dependencyFailurePhase(e: unknown): string {
  if (e instanceof TrustBlockError) return "trust_blocked";
  if (e instanceof RegistryError && FETCH_FAILURE_CODES.has(e.code)) return "download_failed";
  if (e instanceof RegistryError && e.code === "ERR_REGISTRY_INSTALL_REFUSED") {
    return "update_conflicts";
  }
  return "signature_failed";
}
