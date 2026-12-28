// The sandbox manifest of a connector that calls a host the owner configured.

import type { ExtensionManifest } from "../../../extensions/manifest.ts";
import { manifestWithExtraNetworkHosts, storedUrlHosts } from "../first-party-manifests.ts";

/**
 * For a connector whose MCP process calls a host taken from CONFIG rather than a fixed vendor
 * endpoint. The static manifest cannot name that host, so on a per-host sandbox (Linux with the
 * helper) the process could not reach its own API, and on macOS, which enforces only ports, it could
 * not reach one on a port nothing else declared. Merges the configured URL's host into the
 * manifest; an absent or unparseable URL adds nothing, leaving the static allowlist as it was.
 *
 * Returns the MANIFEST, not a wrapped spec: each site still calls `wrapServerSpec` itself, which is
 * the shape the I15 static rule (D10) recognises around a `connectorSpawn` literal.
 */
export function manifestWithConfiguredHost(
  serviceId: string,
  configuredUrl: string | null,
): ExtensionManifest {
  const hosts = configuredUrl === null ? [] : storedUrlHosts(serviceId, configuredUrl);
  // The URL is one the owner stored for this connector (Vault), so its host is the owner's.
  return manifestWithExtraNetworkHosts(serviceId, hosts, { ownerConfigured: hosts });
}
