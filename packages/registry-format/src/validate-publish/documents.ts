/** Strict readers of the JSON documents a publish carries: the registry config, the request, the manifest. */

import { MAX_MANIFEST_BYTES } from "../caps.ts";
import { RegistryError } from "../errors.ts";
import {
  assertCanonicalExtensionId,
  assertPublishableExtensionId,
  assertSafeExtensionId,
} from "../extension-id.ts";
import { isValidSemver } from "../index-format.ts";
import { type ExtensionManifest, parseExtensionManifestForRegistry } from "../manifest.ts";
import type { PublishRequest, RegistryConfig } from "./types.ts";

const MAX_SMALL_JSON_BYTES = 4096;
const PUBLISH_REQUEST_KEYS = ["id", "version", "channel", "publisherFingerprint"] as const;
const CONFIG_KEYS = ["format", "requirePublisherNamespace"] as const;
const FINGERPRINT_RE = /^[0-9a-f]{32}$/;

function decodeJsonObject(
  bytes: Uint8Array,
  what: string,
  fail: (detail: string) => RegistryError,
): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw fail(`${what} is not valid UTF-8 JSON`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw fail(`${what} must be a JSON object`);
  }
  return raw as Record<string, unknown>;
}

/** Exactly `keys`: an unknown key is refused, a missing one too. */
function requireExactKeys(
  o: Record<string, unknown>,
  keys: readonly string[],
  what: string,
  fail: (detail: string) => RegistryError,
): void {
  for (const k of Object.keys(o)) {
    if (!keys.includes(k)) throw fail(`${what} has an unknown key: ${k}`);
  }
  for (const k of keys) {
    if (!Object.hasOwn(o, k)) throw fail(`${what} is missing key: ${k}`);
  }
}

const configInvalid = (detail: string): RegistryError =>
  new RegistryError("ERR_REGISTRY_CONFIG_INVALID", detail);

/** Parse `nimbus-registry.json` strictly: unknown keys are refused, so a rule cannot be misspelled. */
export function parseRegistryConfig(bytes: Uint8Array): RegistryConfig {
  const what = "nimbus-registry.json";
  if (bytes.byteLength > MAX_SMALL_JSON_BYTES) throw configInvalid(`${what} is too large`);
  const o = decodeJsonObject(bytes, what, configInvalid);
  requireExactKeys(o, CONFIG_KEYS, what, configInvalid);
  if (o["format"] !== 1) throw configInvalid(`${what} has an unsupported format`);
  const ns = o["requirePublisherNamespace"];
  if (typeof ns !== "boolean") {
    throw configInvalid(`${what}.requirePublisherNamespace must be a boolean`);
  }
  return { format: 1, requirePublisherNamespace: ns };
}

/**
 * The rules a merged publish meets: the stricter of `gh-pages`'s config (the last signed run's) and
 * the default branch's (`undefined` when that ref has no `nimbus-registry.json`). The sign job
 * refuses a default branch that loosens `gh-pages`'s, so the stricter one is what sign applies.
 * Shared by the action's `check` and the CLI's `publish`, so the two cannot disagree.
 */
export function effectiveRegistryConfig(
  pages: RegistryConfig | undefined,
  defaultBranch: RegistryConfig | undefined,
): RegistryConfig {
  return {
    format: 1,
    requirePublisherNamespace:
      (pages?.requirePublisherNamespace ?? false) ||
      (defaultBranch?.requirePublisherNamespace ?? false),
  };
}

export const requestInvalid = (detail: string): RegistryError =>
  new RegistryError("ERR_REGISTRY_PUBLISH_REQUEST_INVALID", detail);

// Rule 1.
export function parsePublishRequest(bytes: Uint8Array): PublishRequest {
  const what = "publish-request.json";
  if (bytes.byteLength > MAX_SMALL_JSON_BYTES) throw requestInvalid(`${what} is too large`);
  const o = decodeJsonObject(bytes, what, requestInvalid);
  requireExactKeys(o, PUBLISH_REQUEST_KEYS, what, requestInvalid);
  const { id, version, channel, publisherFingerprint } = o;
  if (typeof id !== "string" || typeof version !== "string") {
    throw requestInvalid(`${what}.id and .version must be strings`);
  }
  if (channel !== "stable" && channel !== "beta") {
    throw requestInvalid(`${what}.channel must be "stable" or "beta"`);
  }
  if (typeof publisherFingerprint !== "string" || !FINGERPRINT_RE.test(publisherFingerprint)) {
    throw requestInvalid(`${what}.publisherFingerprint must be 32 lowercase hex characters`);
  }
  return { id, version, channel, publisherFingerprint };
}

const manifestInvalid = (detail: string): RegistryError =>
  new RegistryError("ERR_REGISTRY_MANIFEST_INVALID", detail);

// Rule 2. Returns the parsed manifest and the raw object the signature covers.
export function parseCandidateManifest(bytes: Uint8Array): {
  manifest: ExtensionManifest;
  raw: Record<string, unknown>;
} {
  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    throw new RegistryError(
      "ERR_REGISTRY_TOO_LARGE",
      `manifest exceeds ${String(MAX_MANIFEST_BYTES)} bytes`,
    );
  }
  const raw = decodeJsonObject(bytes, "manifest", manifestInvalid);
  let manifest: ExtensionManifest;
  try {
    manifest = parseExtensionManifestForRegistry(new TextDecoder().decode(bytes)).manifest;
    assertSafeExtensionId(manifest.id);
  } catch (e) {
    if (e instanceof RegistryError) throw e;
    throw manifestInvalid((e as Error).message);
  }
  // The parser trims; a published id and version are the exact strings it would keep.
  assertCanonicalExtensionId(typeof raw["id"] === "string" ? raw["id"] : "");
  // A registry serves the id as a git branch, a client directory and a Pages URL path.
  assertPublishableExtensionId(manifest.id);
  if (raw["version"] !== manifest.version) {
    throw manifestInvalid(`version ${JSON.stringify(raw["version"])} has surrounding whitespace`);
  }
  if (!isValidSemver(manifest.version)) {
    throw manifestInvalid(`version ${JSON.stringify(manifest.version)} is not strict semver`);
  }
  // Build metadata has no SemVer precedence: `1.0.0+r2` would be a second `1.0.0`.
  if (manifest.version.includes("+")) {
    throw manifestInvalid(
      `version ${manifest.version} carries build metadata, which a published version may not`,
    );
  }
  return { manifest, raw };
}
