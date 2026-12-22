/** `registry.info`: one extension's signed index entry, its newest manifest and the evidence about it. */

import { createHash } from "node:crypto";
import {
  authorMetadataView,
  isStarterPack,
  provenanceMatching,
  publisherKeyFingerprint,
  RegistryError,
  readManifestRepository,
  readRegistryReportUrl,
} from "@nimbus-dev/registry-format";
import { accessEvidence } from "../../extensions/extension-evidence.ts";
import { parseExtensionManifestForRegistry } from "../../extensions/manifest.ts";
import {
  BUILTIN_REGISTRY_NAME,
  builtinRegistryOf,
} from "../../extensions/registry/builtin-registry.ts";
import { fetchRegistryBytes } from "../../extensions/registry/registry-fetch.ts";
import { readRegistryLiveness } from "../../extensions/registry/registry-liveness.ts";
import {
  type ResolvedEntry,
  resolveRegistryEntry,
} from "../../extensions/registry/registry-resolve.ts";
import { versionEvidence } from "../../extensions/registry/version-evidence.ts";
import { blocksFor } from "../../extensions/trust/trust-blocks.ts";
import { verifiedPublisherFor } from "../../extensions/trust/verified-publisher.ts";
import { sha256HexEqualConstantTime } from "../../util/timing-safe-compare.ts";
import { qualityOf, versionsNewestFirst } from "./entry-view.ts";
import { requireFetch, stringParam } from "./params.ts";
import type { Hit, RegistryRpcOptions } from "./types.ts";

/** A registry manifest is a small JSON document; anything larger is refused. */
const MAX_MANIFEST_BYTES = 64 * 1024;

/**
 * Where users report an extension of the registry `found` resolved (spec § 6.11): its signed
 * index's `reportUrl` when that is a valid `https:` URL, else — for the built-in official registry
 * only — the baked one; otherwise `null`. Always the extension's OWN registry, so a third-party
 * extension is never reported to Nimbus's repository.
 */
function reportUrlOf(found: ResolvedEntry, o: RegistryRpcOptions): string | null {
  const fromIndex = readRegistryReportUrl(found.index);
  if (fromIndex !== undefined) return fromIndex;
  if (found.reg.name !== BUILTIN_REGISTRY_NAME) return null;
  return builtinRegistryOf(o.fetch ?? {})?.reportUrl ?? null;
}

export async function handleInfo(
  rec: Record<string, unknown> | undefined,
  o: RegistryRpcOptions,
): Promise<Hit> {
  const id = stringParam(rec, "id");
  const registryName = rec?.["registry"] === undefined ? undefined : stringParam(rec, "registry");
  const fetch = requireFetch(o.fetch);
  const found = await resolveRegistryEntry({ ...fetch, db: o.db }, id, registryName);
  // `reportOnly`: the report destination comes from the signed index alone, so an extension whose
  // newest manifest is missing or fails its hash (the case most worth reporting) still has one.
  if (rec?.["reportOnly"] === true) {
    return {
      kind: "hit",
      value: { registry: found.reg.name, id, reportUrl: reportUrlOf(found, o) },
    };
  }
  const entry = found.entry;
  const versions = versionsNewestFirst(entry);
  const newest = versions[0];
  if (newest === undefined) {
    throw new RegistryError("ERR_REGISTRY_INDEX_INVALID", `"${id}" has no versions`);
  }
  const bytes = await fetchRegistryBytes({ ...fetch, db: o.db }, found.reg, newest[1].manifest, {
    method: "registry.manifest",
    extensionId: id,
    version: newest[0],
    maxBytes: MAX_MANIFEST_BYTES,
  });
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (!sha256HexEqualConstantTime(digest, newest[1].manifestSha256)) {
    throw new RegistryError(
      "ERR_REGISTRY_HASH_MISMATCH",
      `the manifest of ${id}@${newest[0]} does not match the hash the index signed`,
    );
  }
  const text = new TextDecoder().decode(bytes);
  const { manifest } = parseExtensionManifestForRegistry(text);
  // The newest version's signed liveness entry: a missing or unreadable file only changes the
  // Checked line (I51), and the read never throws.
  // A starter pack runs nothing and reads "not checked", so it makes no liveness request. A caller
  // that reads only the signed score (`nimbus eval --installed`) passes `liveness: false`, so a
  // run over many extensions makes no liveness request and never waits on one; its Checked line
  // then reads "no checks available", which that caller never shows.
  const starterPack = isStarterPack(manifest);
  const liveness =
    starterPack || rec?.["liveness"] === false
      ? undefined
      : await readRegistryLiveness(
          {
            ...fetch,
            db: o.db,
            ...(o.livenessTimeoutMs === undefined
              ? {}
              : { livenessTimeoutMs: o.livenessTimeoutMs }),
          },
          found.reg,
          found.index,
          id,
          newest[0],
        );
  // Provenance (trust layer PR 4c): the newest version only — the one whose manifest was just
  // fetched and hash-checked — and only when that publisher-signed manifest names the same
  // repository the registry verified the build from.
  const parsedManifest = JSON.parse(text) as unknown;
  const provenance = provenanceMatching(newest[1], readManifestRepository(parsedManifest)) ?? null;
  const authorMetadata = authorMetadataView(parsedManifest);
  return {
    kind: "hit",
    value: {
      registry: found.reg.name,
      id,
      publisherId: entry.publisher.id,
      publisherFingerprint: publisherKeyFingerprint(entry.publisher.key),
      reportUrl: reportUrlOf(found, o),
      provenance,
      ...authorMetadata,
      evidence: versionEvidence({
        registry: found.reg.name,
        versions: entry.versions,
        version: newest[0],
        declaresNetwork: manifest.permissions.network.length > 0,
        starterPack,
        ...(liveness === undefined ? {} : { liveness }),
        now: fetch.now(),
      }),
      // The evidence describes the newest LISTED version, which can be a beta a plain install
      // would not take, so the reply says which one.
      evidenceFor: { version: newest[0], channel: newest[1].channel },
      verifiedPublisher: verifiedPublisherFor(o.db, {
        publisherId: entry.publisher.id,
        keyFingerprint: publisherKeyFingerprint(entry.publisher.key),
        source: { registry: found.reg.name, rootFingerprint: found.reg.rootFingerprint },
      }),
      versions: versions.map(([version, v], i) => ({
        version,
        channel: v.channel,
        publishedAt: v.publishedAt,
        packageSizeBytes: v.packageSizeBytes,
        // I48, per version: the publisher key is revoked, or this version is taken down (the same
        // check `search` makes for the offered version). Install refuses a blocked version.
        blocked:
          blocksFor(o.db, {
            extensionId: id,
            version,
            publisherId: entry.publisher.id,
            keyFingerprint: publisherKeyFingerprint(entry.publisher.key),
            source: { registry: found.reg.name, rootFingerprint: found.reg.rootFingerprint },
          }).length > 0,
        ...qualityOf(v),
        ...(i === 0
          ? {
              permissions: manifest.permissions,
              // No install path exists yet, so the own-files check is skipped and never reported.
              access: accessEvidence(o.evidence, manifest.permissions),
            }
          : {}),
      })),
    },
  };
}
