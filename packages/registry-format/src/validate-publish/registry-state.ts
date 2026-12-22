/** Holds a candidate against what the registry already publishes: versions and publisher keys. */

import semver from "semver";
import { codeUnitCompare } from "../code-unit-compare.ts";
import { RegistryError } from "../errors.ts";
import { deriveExtensionServiceId, findServiceIdPrefixCollision } from "../extension-id.ts";
import { publisherKeyFingerprint } from "../fingerprint.ts";
import type { RegistryChannel, RegistryIndex } from "../index-format.ts";
import type { ExtensionManifest } from "../manifest.ts";
import { publisherKeyStanding } from "../publisher-statements.ts";

/** Service ids of every indexed id. One no client could ever approve has none and collides with nothing. */
function indexedServiceIds(signed: RegistryIndex): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of Object.keys(signed.extensions)) {
    try {
      out.set(deriveExtensionServiceId(id), id);
    } catch {
      // Not derivable: never runnable, so it occupies no service id.
    }
  }
  return out;
}

/**
 * Rule 9: a publisher publishes with its ONE current key — the key every key the index binds to it
 * leads to through the index's `key.rotate` statements — and never with a revoked one
 * (`publisher-statements.ts`). A publisher with no bound key may use any key not revoked here.
 */
function assertCurrentPublisherKey(
  publisher: { id: string; key: string },
  signed: RegistryIndex,
): void {
  const standing = publisherKeyStanding(signed, publisher.id, publisher.key);
  if (standing.ok) return;
  const fp = publisherKeyFingerprint(publisher.key);
  const current = standing.current.map(publisherKeyFingerprint).join(", ");
  if (standing.current.length === 0 && standing.reason !== "revoked") {
    throw keyConflict(
      `publisher ${publisher.id} has no current key in this registry (its key chain ends in a revoked key, or loops); no key can publish until the registry maintainer resolves it`,
    );
  }
  switch (standing.reason) {
    case "revoked":
      throw new RegistryError(
        "ERR_REGISTRY_PUBLISHER_KEY_REVOKED",
        `publisher ${publisher.id}'s key ${fp} is revoked in this registry (itself or a key it was rotated from)`,
      );
    case "superseded":
      throw keyConflict(
        `publisher ${publisher.id}'s key ${fp} is superseded by ${current}; sign with the current key`,
      );
    case "fork":
      throw keyConflict(
        `publisher ${publisher.id}'s key rotations fork or loop (current keys: ${current || "none"}); no key can publish until the registry maintainer resolves it`,
      );
    case "unrelated": {
      const bound = Object.entries(signed.extensions)
        .filter(([, e]) => e.publisher.id === publisher.id)
        .map(([id]) => id)
        .sort(codeUnitCompare)
        .join(", ");
      throw keyConflict(
        `publisher ${publisher.id} is bound to key ${current || "(revoked)"} by indexed extension ${bound}; this manifest is signed by ${fp}, which no key.rotate in the index reaches — include the key.rotate statement with --statement`,
      );
    }
  }
}

/**
 * Rule 9, second half: adding a version signed by a rotated key moves the extension's index entry
 * to that key (`publisherAfterPublish`), and the gateway installs a version only when its manifest
 * key equals the entry's. A beta under the new key would therefore break the default install of
 * the newest stable version, still signed by the old key — so the first version under a new key
 * of an EXISTING extension must be stable.
 */
export function assertKeyMoveOnStable(
  id: string,
  publisher: { id: string; key: string },
  channel: RegistryChannel,
  signed: RegistryIndex,
): void {
  const existing = Object.hasOwn(signed.extensions, id) ? signed.extensions[id] : undefined;
  if (existing === undefined || existing.publisher.key === publisher.key || channel === "stable") {
    return;
  }
  throw keyConflict(
    `${id} is bound to key ${publisherKeyFingerprint(existing.publisher.key)}; publish the first version under key ${publisherKeyFingerprint(publisher.key)} on the stable channel, or default installs of the newest stable version would break`,
  );
}

const keyConflict = (detail: string): RegistryError =>
  new RegistryError("ERR_REGISTRY_PUBLISHER_KEY_CONFLICT", detail);

// Rules 8, 9, 10: everything decided by the signed registry state.
export function assertRegistryState(
  m: ExtensionManifest,
  publisher: { id: string; key: string },
  serviceId: string,
  signed: RegistryIndex,
): boolean {
  const existing = Object.hasOwn(signed.extensions, m.id) ? signed.extensions[m.id] : undefined;
  if (existing === undefined) {
    const indexed = indexedServiceIds(signed);
    const hit = findServiceIdPrefixCollision(serviceId, [...indexed.keys()]);
    if (hit !== undefined) {
      throw new RegistryError(
        "ERR_REGISTRY_SERVICE_ID_COLLISION",
        `service id ${serviceId} of new id ${m.id} collides with ${hit} of indexed id ${String(indexed.get(hit))}`,
      );
    }
  }
  if (existing !== undefined && existing.publisher.id !== publisher.id) {
    throw new RegistryError(
      "ERR_REGISTRY_PUBLISHER_KEY_CONFLICT",
      `${m.id} is bound to publisher ${existing.publisher.id}`,
    );
  }
  assertCurrentPublisherKey(publisher, signed);
  if (existing !== undefined) {
    // Equal precedence, not just an equal string: an indexed `1.0.0+r1` already IS `1.0.0`.
    const taken = Object.keys(existing.versions).find(
      (v) => v === m.version || semver.compare(v, m.version) === 0,
    );
    if (taken !== undefined) {
      throw new RegistryError(
        "ERR_REGISTRY_VERSION_EXISTS",
        `${m.id}@${m.version} is already in the index (as ${taken})`,
      );
    }
  }
  return existing === undefined;
}
