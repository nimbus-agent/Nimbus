import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";

import type { ExtensionRow } from "../automation/extension-store.ts";
import { sha256HexEqualConstantTime } from "../util/timing-safe-compare.ts";
import type { NimbusVault } from "../vault/index.ts";
import { type ExtensionManifest, resolveExtensionManifestPath } from "./manifest.ts";
import { readPublisherKeyFor } from "./publisher-keys.ts";
import { ExtensionRunGrantError } from "./run-grant-error.ts";
import type { ExtensionRunGrantRow } from "./run-grant-store.ts";
import {
  blockSubjectForInstalled,
  blocksFor,
  blocksForInstalled,
  describeBlock,
  type TrustBlock,
  unacknowledged,
} from "./trust/trust-blocks.ts";
import { type SignedManifestShape, verifyManifestSignature } from "./verify-signature.ts";

/*
 * The trust half of `verified-extension.ts`'s pre-spawn re-verification: step 4a (I48 blocks) and
 * steps 6 / 6a (I16 publisher signature, and a revocation of the key the Vault holds now). Split
 * out unchanged so the verifier stays under the file-size cap; the ORDER the checks run in is still
 * `readVerifiedExtensionForSpawn`'s, and only it and `readVerifiedExtensionForEval` call these.
 */

function refuse(code: ConstructorParameters<typeof ExtensionRunGrantError>[0], msg: string): never {
  throw new ExtensionRunGrantError(code, msg);
}

/**
 * The source of an I48 acknowledgement: a run grant's `trust_ack_json`, or `undefined` for a caller
 * that holds none (evaluation), so every open block refuses.
 */
export type TrustAckSource = Pick<ExtensionRunGrantRow, "trust_ack_json"> | undefined;

/**
 * Re-reads the manifest bytes for the signature check and hash-checks them against the row again,
 * so the object verified is byte-identical to the one `readVerifiedManifest` parsed in step 4. The
 * raw object (not the parsed `ExtensionManifest`) is what the signature covers, exactly as the
 * startup pass (`verify-extensions.ts`) verifies it.
 */
function readRawManifestForSignature(row: ExtensionRow): SignedManifestShape {
  const p = resolveExtensionManifestPath(row.install_path);
  let bytes: Buffer | undefined;
  try {
    bytes = p === undefined ? undefined : readFileSync(p);
  } catch {
    bytes = undefined;
  }
  if (bytes === undefined) {
    refuse("ERR_EXTENSION_RUN_UNVERIFIED", `${row.id}'s manifest could not be read`);
  }
  const hex = createHash("sha256").update(bytes).digest("hex");
  if (!sha256HexEqualConstantTime(hex, row.manifest_hash)) {
    refuse("ERR_EXTENSION_RUN_UNVERIFIED", `${row.id}'s manifest changed during verification`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    refuse("ERR_EXTENSION_RUN_UNVERIFIED", `${row.id}'s manifest is not valid JSON: ${msg}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    refuse("ERR_EXTENSION_RUN_UNVERIFIED", `${row.id}'s manifest is not an object`);
  }
  return parsed as SignedManifestShape;
}

/**
 * I48: the refusal for blocks the acknowledgement does not name, if any. With no acknowledgement
 * (`grant` undefined) every block is open, so any block refuses.
 */
function refuseUnacknowledged(
  row: ExtensionRow,
  code: "ERR_EXTENSION_KEY_REVOKED" | "ERR_EXTENSION_TAKEN_DOWN",
  blocks: readonly TrustBlock[],
  grant: TrustAckSource,
): void {
  const open = unacknowledged(blocks, grant?.trust_ack_json);
  if (open.length === 0) return;
  const remedy =
    grant === undefined
      ? "It cannot be evaluated while it is blocked"
      : `It runs again only if you approve it with \`nimbus extension approve ${row.id}\``;
  refuse(code, `${row.id}: ${open.map(describeBlock).join("; ")}. ${remedy}`);
}

/**
 * Step 4a (I48): a block on this extension that the run grant did not acknowledge refuses the spawn
 * BEFORE the tree is hashed — a revocation of the key recorded at install (or, before the backfill,
 * the declared key) first, since it covers every version; then a takedown.
 */
export function assertNotBlocked(
  db: Database,
  row: ExtensionRow,
  manifest: ExtensionManifest,
  grant: TrustAckSource,
): void {
  const blocks = blocksForInstalled(db, row, manifest);
  refuseUnacknowledged(
    row,
    "ERR_EXTENSION_KEY_REVOKED",
    blocks.filter((b) => b.kind === "key.revoke"),
    grant,
  );
  refuseUnacknowledged(
    row,
    "ERR_EXTENSION_TAKEN_DOWN",
    blocks.filter((b) => b.kind === "extension.takedown"),
    grant,
  );
}

/**
 * Step 6a (I48): a revocation of the key the Vault holds NOW — the one the signature is about to be
 * checked against, which step 4a could not see — that the grant did not acknowledge refuses the
 * spawn before the signature is checked, so the refusal names the revocation.
 */
function assertKeyNotRevoked(
  db: Database,
  row: ExtensionRow,
  manifest: ExtensionManifest,
  grant: TrustAckSource,
  vaultKey: Uint8Array,
): void {
  const base = blockSubjectForInstalled(row, manifest);
  const keyFingerprint = publisherKeyFingerprint(Buffer.from(vaultKey).toString("base64"));
  const blocks = blocksFor(db, { ...base, keyFingerprint }).filter((b) => b.kind === "key.revoke");
  refuseUnacknowledged(row, "ERR_EXTENSION_KEY_REVOKED", blocks, grant);
}

/**
 * Step 6 (I16 at spawn): a manifest that names a publisher must verify against the key cached in
 * the Vault NOW. Fail-closed on every arm — a key evicted after approval, a missing signature, a
 * mismatch — and never fall back to "unsigned": only a manifest with no `publisher` at all is
 * unsigned, which is what the owner approved for it.
 */
export async function assertPublisherSignature(
  db: Database,
  row: ExtensionRow,
  manifest: ExtensionManifest,
  grant: TrustAckSource,
  vault: NimbusVault,
): Promise<void> {
  if (manifest.publisher === undefined) return;
  const raw = readRawManifestForSignature(row);
  if (typeof raw.signature !== "string" || raw.signature === "") {
    refuse(
      "ERR_EXTENSION_RUN_UNVERIFIED",
      `${row.id} names publisher "${manifest.publisher.id}" but carries no signature`,
    );
  }
  let key: Uint8Array | undefined;
  try {
    // The key the row recorded at install (several may be trusted after a rotation).
    key = await readPublisherKeyFor(
      vault,
      manifest.publisher.id,
      row.publisher_key_fingerprint ?? null,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    refuse(
      "ERR_EXTENSION_RUN_UNVERIFIED",
      `${row.id}'s publisher key for "${manifest.publisher.id}" could not be read from the Vault: ${msg}`,
    );
  }
  if (key === undefined) {
    refuse(
      "ERR_EXTENSION_RUN_UNVERIFIED",
      `${row.id}'s publisher key for "${manifest.publisher.id}" is not in the Vault; reinstall it`,
    );
  }
  // 6a
  assertKeyNotRevoked(db, row, manifest, grant, key);
  try {
    await verifyManifestSignature(raw, key);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    refuse(
      "ERR_EXTENSION_RUN_UNVERIFIED",
      `${row.id} failed publisher signature verification: ${msg}`,
    );
  }
}
