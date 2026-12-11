import { posix } from "node:path";
import { sidecarCandidates } from "../sidecar-dirs.ts";

/**
 * Where the Linux sandbox helper binary is (I50). Split from `linux-forwarder.ts`, which is over
 * the file-size cap; `linux.ts` resolves the helper here in the gateway and again inside the
 * sandbox wrapper, from the wrapper's own environment (`sandboxWrapperOnlyEnv` forwards
 * `NIMBUS_SANDBOX_HELPER_PATH` and `NIMBUS_SIDECAR_DIR` so both find the same binary).
 */

const HELPER_NAME = "nimbus-sandbox-helper";
const INSTALLED_HELPER = `/usr/lib/nimbus/bin/${HELPER_NAME}`;

export type HelperLookup = (path: string) => boolean;

/**
 * Which helper binary this install uses. An override that names nothing is null rather than falling
 * through, so a typo cannot silently pick a different binary.
 */
export function resolveHelperPath(
  execPath: string,
  env: Readonly<Record<string, string | undefined>>,
  exists: HelperLookup,
): string | null {
  const override = env["NIMBUS_SANDBOX_HELPER_PATH"];
  if (override !== undefined && override !== "") return exists(override) ? override : null;
  const candidates = sidecarCandidates(HELPER_NAME, execPath, env, "linux", posix);
  return candidates.find(exists) ?? (exists(INSTALLED_HELPER) ? INSTALLED_HELPER : null);
}

/** What `probeHelper` reports when {@link resolveHelperPath} found nothing: every place it looked. */
export const HELPER_NOT_FOUND_REASON =
  "nimbus-sandbox-helper not found (set NIMBUS_SANDBOX_HELPER_PATH, or install it in NIMBUS_SIDECAR_DIR, beside the gateway, or at /usr/lib/nimbus/bin)";

/**
 * Why a SET helper override is unusable, or null. An operator who names a helper asked for that
 * helper's filtering; one that names nothing is a refusal, never a fall back to the whole network
 * (`--share-net`) or to a different binary.
 */
export function helperOverrideRefusal(
  env: Readonly<Record<string, string | undefined>>,
  exists: HelperLookup,
): string | null {
  const override = env["NIMBUS_SANDBOX_HELPER_PATH"];
  if (override === undefined || override === "" || exists(override)) return null;
  return `nimbus-sandbox-helper not found: NIMBUS_SANDBOX_HELPER_PATH names ${override}, which does not exist (unset it to use the installed helper)`;
}
