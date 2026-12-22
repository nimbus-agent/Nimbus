/** The maintainer's keys and the signed index they own: how it is checked and re-signed. */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  publicKeyFromSeed,
  type RegistryIndex,
  signIndex,
  verifyIndexSignature,
} from "@nimbus-dev/registry-format";
import { encodeBase64 } from "../../lib/extension-signing.ts";
import { MaintainError, type ParsedArgs } from "../../lib/maintain-shared.ts";
import { readIndexFile, writeIndexAtomic } from "../../lib/registry-index.ts";

export function keyPathOf(p: ParsedArgs): string {
  return p.options.get("--key") ?? join(homedir(), ".nimbus", "registry-key");
}

export function livenessKeyPathOf(p: ParsedArgs): string {
  return p.options.get("--liveness-key") ?? join(homedir(), ".nimbus", "registry-liveness-key");
}

/** Read the folder's index and require it to be signed by THIS key before anything is changed. */
export function loadOwnedIndex(dir: string, seed: Uint8Array): RegistryIndex {
  const path = join(dir, "index.json");
  if (!existsSync(path)) throw new MaintainError(`${path} not found; run \`maintain init\` first`);
  const index = readIndexFile(path);
  if (index.rootKey !== encodeBase64(publicKeyFromSeed(seed))) {
    throw new MaintainError("this registry is signed by a different key than --key");
  }
  if (!verifyIndexSignature(index)) {
    throw new MaintainError("the existing index.json does not verify");
  }
  return index;
}

export async function resign(
  dir: string,
  seed: Uint8Array,
  prev: RegistryIndex,
  extensions: RegistryIndex["extensions"],
  fields: { statements?: unknown[]; reportUrl?: string; livenessKey?: string } = {},
): Promise<RegistryIndex> {
  // Carry every field this command does not manage (e.g. `packs`) through: rebuilding the index
  // from a fixed field list would drop them under a signature that still verifies.
  const { signature: _previousSignature, ...carried } = prev;
  const next = await signIndex(
    {
      ...carried,
      ...fields,
      format: 1,
      sequence: prev.sequence + 1,
      generatedAt: new Date().toISOString(),
      extensions,
    },
    seed,
  );
  writeIndexAtomic(dir, next);
  return next;
}
