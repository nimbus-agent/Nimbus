/**
 * THE publish validator: the one function the CLI `publish`, `registry maintain add` and the
 * registry action's `check` and `sign` modes call to decide whether a candidate
 * `extensions/<id>/<version>/` may enter a registry. It is the content boundary of the registry, so
 * every rule lives here and nowhere else (design § 11 rules 1, 2, 4, 5).
 *
 * The checks run in a fixed order: cheap structural checks (publish request, manifest size and
 * parse) first, then the publisher signature, then the rules over the signed registry state, and
 * the package — the only expensive step — last. The first failure throws a `RegistryError`.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// NOSONAR S1874: deprecated in SDK 1.32.0; the `@nimbus-dev/sdk/signing` JWS replacement is a different
// contract from the flat `publisher.key` + `signature` shape. This is the same verify the gateway runs at install and at
// every startup (I16), so a manifest accepted here is one every client accepts.
import { verifyManifestSignature } from "@nimbus-dev/sdk"; // NOSONAR S1874
import { assertAuthorMetadata } from "./author-metadata.ts";
import { MAX_PACKAGE_BYTES } from "./caps.ts";
import { RegistryError } from "./errors.ts";
import { isEvalSuiteFile } from "./eval-suite.ts";
import { deriveExtensionServiceId } from "./extension-id.ts";
import { publisherKeyFingerprint } from "./fingerprint.ts";
import type { RegistryIndex } from "./index-format.ts";
import { inspectPackage } from "./inspect.ts";
import { type ExtensionManifest, isStarterPack } from "./manifest.ts";
import { PACKAGE_MANIFEST_FILE } from "./package-set.ts";
import { readManifestRepository } from "./provenance.ts";
import {
  parseCandidateManifest,
  parsePublishRequest,
  requestInvalid,
} from "./validate-publish/documents.ts";
import { assertFileSet } from "./validate-publish/file-set.ts";
import { assertKeyMoveOnStable, assertRegistryState } from "./validate-publish/registry-state.ts";
import type {
  PublishCandidate,
  PublishRequest,
  PublishVerdict,
  RegistryConfig,
} from "./validate-publish/types.ts";

export { effectiveRegistryConfig, parseRegistryConfig } from "./validate-publish/documents.ts";
export type { PublishCandidate, PublishVerdict, RegistryConfig } from "./validate-publish/types.ts";

// Rule 3.
function assertCoordinates(c: PublishCandidate, m: ExtensionManifest, req: PublishRequest): void {
  for (const [field, dir, fromReq] of [
    ["id", c.dirId, req.id],
    ["version", c.dirVersion, req.version],
  ] as const) {
    const fromManifest = m[field];
    if (dir !== fromManifest || fromReq !== fromManifest) {
      throw requestInvalid(
        `manifest ${field} ${JSON.stringify(fromManifest)} must equal the directory's ` +
          `(${JSON.stringify(dir)}) and publish-request.json's (${JSON.stringify(fromReq)})`,
      );
    }
  }
}

// Rule 4. The manifest's OWN key: what the signed index will then bind to this publisher id.
async function assertSigned(
  m: ExtensionManifest,
  raw: Record<string, unknown>,
): Promise<{ id: string; key: string }> {
  if (m.publisher === undefined || m.signature === undefined) {
    throw new RegistryError(
      "ERR_REGISTRY_SIGNATURE_INVALID",
      "a published manifest must carry publisher and signature",
    );
  }
  try {
    await verifyManifestSignature(raw, new Uint8Array(Buffer.from(m.publisher.key, "base64"))); // NOSONAR S1874
  } catch {
    throw new RegistryError(
      "ERR_REGISTRY_SIGNATURE_INVALID",
      `manifest signature does not verify with publisher ${m.publisher.id}'s key`,
    );
  }
  return m.publisher;
}

const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/**
 * Decide whether `c` may enter the registry whose signed state is `signed` (the caller verified it)
 * and whose rules are `config`. Scratch files go into a fresh directory inside `work`, removed on
 * return; nothing outside `work` is written. Throws the first `RegistryError` in rule order.
 */
export async function validatePublish(
  c: PublishCandidate,
  signed: RegistryIndex,
  config: RegistryConfig,
  work: string,
): Promise<PublishVerdict> {
  const req = parsePublishRequest(c.publishRequestBytes); // 1
  const { manifest: m, raw } = parseCandidateManifest(c.manifestBytes); // 2
  assertAuthorMetadata(raw); // 2b
  // Optional and never a refusal: a malformed value is simply absent (provenance never blocks).
  const repository = readManifestRepository(raw);
  assertCoordinates(c, m, req); // 3
  const publisher = await assertSigned(m, raw); // 4
  if (req.publisherFingerprint !== publisherKeyFingerprint(publisher.key)) {
    throw requestInvalid(
      `publish-request.json.publisherFingerprint does not match publisher ${publisher.id}'s key`,
    ); // 5
  }
  if (config.requirePublisherNamespace) {
    const ns = `${publisher.id}/`;
    if (!m.id.startsWith(ns) || m.id.length === ns.length) {
      throw new RegistryError(
        "ERR_REGISTRY_NAMESPACE_REQUIRED",
        `this registry requires ids of the form ${ns}<name>; got ${m.id}`,
      ); // 6
    }
  }
  const serviceId = deriveExtensionServiceId(m.id); // 7
  const newId = assertRegistryState(m, publisher, serviceId, signed); // 8, 9, 10
  assertKeyMoveOnStable(m.id, publisher, req.channel, signed); // 9

  if (c.packageBytes.byteLength > MAX_PACKAGE_BYTES) {
    throw new RegistryError(
      "ERR_REGISTRY_TOO_LARGE",
      `package exceeds ${String(MAX_PACKAGE_BYTES)} bytes`,
    ); // 11
  }
  const scratch = mkdtempSync(join(work, "validate-"));
  try {
    const tgz = join(scratch, "package.tgz");
    writeFileSync(tgz, c.packageBytes);
    let inspected: Awaited<ReturnType<typeof inspectPackage>>;
    try {
      inspected = await inspectPackage(tgz, scratch); // 11
    } catch (e) {
      if (e instanceof RegistryError) throw e;
      throw new RegistryError(
        "ERR_REGISTRY_EXTRACT_FAILED",
        `package could not be read: ${(e as Error).message}`,
      );
    }
    if (!Buffer.from(c.manifestBytes).equals(inspected.manifestBytes)) {
      throw new RegistryError(
        "ERR_REGISTRY_MANIFEST_MISMATCH",
        `the package's ${PACKAGE_MANIFEST_FILE} differs from the committed manifest.json`,
      ); // 12
    }
    assertFileSet(m, inspected.files); // 13
    return {
      id: m.id,
      version: m.version,
      channel: req.channel,
      name: m.name ?? m.id,
      publisher: { id: publisher.id, key: publisher.key },
      entryHash: inspected.entryHash,
      manifestSha256: sha256Hex(c.manifestBytes),
      packageSha256: sha256Hex(c.packageBytes),
      packageSizeBytes: c.packageBytes.byteLength,
      newId,
      hasEvals: inspected.files.some((f) => isEvalSuiteFile(f)),
      starterPack: isStarterPack(m),
      permissions: m.permissions,
      ...(repository !== undefined && { repository }),
      ...(repository === undefined &&
        raw["repository"] !== undefined && { repositoryIgnored: true }),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
