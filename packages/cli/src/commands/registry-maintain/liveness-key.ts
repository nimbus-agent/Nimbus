/** `maintain set-liveness-key`: name the key the scheduled liveness job signs with. */

import { resolve } from "node:path";
import { canonicalKeyBytes, publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { encodeBase64, generateEd25519Keypair } from "../../lib/extension-signing.ts";
import {
  isSameOrInside,
  loadSeed,
  MaintainError,
  type MaintainIo,
  type ParsedArgs,
  parseArgs,
  writeKeyFile,
} from "../../lib/maintain-shared.ts";
import { keyPathOf, livenessKeyPathOf, loadOwnedIndex, resign } from "./owned-index.ts";

/** The public key to name, or a fresh pair's (written to `--liveness-key` before anything is signed). */
function livenessKeyArg(p: ParsedArgs, dir: string, rootKeyPath: string, rootKey: string) {
  const given = p.positional[1];
  const generate = p.flags.has("--generate");
  if (p.positional.length !== (generate ? 1 : 2) || generate === (given !== undefined)) {
    throw new MaintainError(
      "set-liveness-key needs <dir> and exactly one of <public key> or --generate",
    );
  }
  if (!generate) {
    if (p.options.has("--liveness-key") || p.flags.has("--force")) {
      throw new MaintainError("--liveness-key and --force go with --generate");
    }
    // Compared as decoded bytes, and before the canonical check, so a non-canonical spelling of
    // the root key is refused as the root key (its padding bits decode away to the same 32 bytes).
    const rootBytes = canonicalKeyBytes(rootKey);
    if (
      rootBytes !== undefined &&
      Buffer.from(rootBytes).equals(Buffer.from(given as string, "base64"))
    ) {
      throw new MaintainError("the liveness key must differ from the registry's root key");
    }
    if (canonicalKeyBytes(given) === undefined) {
      throw new MaintainError(
        "the liveness key must be an Ed25519 public key (canonical base64 of 32 bytes)",
      );
    }
    return { publicKey: given as string };
  }
  const path = livenessKeyPathOf(p);
  if (isSameOrInside(path, dir)) {
    throw new MaintainError(
      `the liveness key ${path} would be inside ${dir}, which is pushed to GitHub; keep it outside the registry folders`,
    );
  }
  if (resolve(path) === resolve(rootKeyPath)) {
    throw new MaintainError(
      `--liveness-key ${path} is the root key's file; the liveness key must be a different key in a different file`,
    );
  }
  const { privkey, pubkey } = generateEd25519Keypair();
  return { publicKey: encodeBase64(pubkey), written: { path, privkey } };
}

export async function maintainSetLivenessKey(args: string[], io: MaintainIo): Promise<void> {
  const p = parseArgs(args, ["--key", "--liveness-key"], ["--generate", "--force"]);
  const dir = p.positional[0];
  if (dir === undefined) throw new MaintainError("set-liveness-key needs <dir>");
  const keyPath = keyPathOf(p);
  const seed = loadSeed(keyPath);
  const index = loadOwnedIndex(dir, seed);
  const { publicKey, written } = livenessKeyArg(p, dir, keyPath, index.rootKey);
  // The private key is on disk before the index names its public half: a failure after this
  // leaves an unused key file, never an index naming a key nobody holds.
  if (written !== undefined) writeKeyFile(written.path, written.privkey, p.flags.has("--force"));
  const next = await resign(dir, seed, index, index.extensions, { livenessKey: publicKey });
  io.stdout(`liveness key set; sequence ${String(next.sequence)}\n`);
  io.stdout(`liveness fingerprint: ${publisherKeyFingerprint(publicKey)}\n`);
  if (written !== undefined) {
    io.stdout(`liveness key file:    ${written.path} (keep it secret and backed up)\n`);
    io.stdout(
      "keep that file outside every clone of the registry repository (this command can only check <dir>)\n",
    );
  }
}
