/** Which of a registry entry's versions a request means. */

import { RegistryError, type RegistryVersionEntry } from "@nimbus-dev/registry-format";
import type { VerifiedPackageBytesRequest } from "./install-types.ts";

/** `--version` is exact; otherwise the semver-newest on `stable`, or on stable and beta for `--channel beta`. */
/**
 * The version to install. An explicit `--version` is taken as asked (and refused later if blocked);
 * otherwise the newest on the channel that nothing blocks (I48), so a taken-down 1.1.0 does not
 * hide a clean 1.0.9. When every candidate is blocked the newest is returned, and the block check
 * that follows refuses it with the reason.
 */
export function selectVersion(
  id: string,
  versions: Readonly<Record<string, RegistryVersionEntry>>,
  req: Pick<VerifiedPackageBytesRequest, "version" | "channel">,
  isBlocked: (version: string) => boolean,
): [string, RegistryVersionEntry] {
  if (req.version !== undefined) {
    const exact = versions[req.version];
    if (exact === undefined) {
      throw new RegistryError(
        "ERR_REGISTRY_VERSION_NOT_FOUND",
        `"${id}" has no version ${req.version} in this registry`,
      );
    }
    return [req.version, exact];
  }
  const wanted = req.channel === "beta" ? ["stable", "beta"] : ["stable"];
  const candidates = Object.entries(versions)
    .filter(([, v]) => wanted.includes(v.channel))
    .sort(([a], [b]) => Bun.semver.order(b, a));
  const newest = candidates.find(([v]) => !isBlocked(v)) ?? candidates[0];
  if (newest === undefined) {
    throw new RegistryError(
      "ERR_REGISTRY_VERSION_NOT_FOUND",
      `"${id}" has no ${wanted.join("/")} version in this registry${
        req.channel === "beta" ? "" : " (pass --channel beta or --version)"
      }`,
    );
  }
  return newest;
}
