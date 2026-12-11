/**
 * scripts/release/sign-sha256sums.ts --tag <vX.Y.Z> <SHA256SUMS> (Phase 9 slice 7b)
 *
 * Writes `<SHA256SUMS>.sig`: base64 Ed25519 over sha256(`nimbus-sha256sums v1\n<tag>\n` + the
 * file's bytes), with the updater key (`UPDATER_SIGNING_KEY`, the key the gateway's self-update
 * manifest is signed with). `nimbus update` verifies it before it runs the release's install script
 * (packages/cli/src/update/release-signature.ts). The tag is inside the signed bytes, so an older
 * release's checksums cannot be replayed as a newer tag's; the prefix keeps this signature apart
 * from every other use of the key (sign-ed25519.ts signs a bare file digest).
 *
 * Unlike sign-ed25519.ts this FAILS without the key: a release must not go out without it.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import nacl from "tweetnacl";

export const SHA256SUMS_SIGNATURE_DOMAIN = "nimbus-sha256sums v1";
const TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** The 32-byte digest the signature covers. The CLI computes the same bytes. */
export function sha256sumsSignedDigest(tag: string, sums: Uint8Array): Uint8Array {
  return new Uint8Array(
    createHash("sha256")
      .update(`${SHA256SUMS_SIGNATURE_DOMAIN}\n${tag}\n`, "utf8")
      .update(sums)
      .digest(),
  );
}

export function signSha256sums(tag: string, sums: Uint8Array, secretKey: Uint8Array): string {
  if (!TAG.test(tag)) throw new Error(`not a release tag: ${tag}`);
  if (secretKey.length !== 64) throw new Error(`the key must be 64 bytes, got ${secretKey.length}`);
  return Buffer.from(nacl.sign.detached(sha256sumsSignedDigest(tag, sums), secretKey)).toString(
    "base64",
  );
}

function main(argv: readonly string[]): number {
  const at = argv.indexOf("--tag");
  const tag = at >= 0 ? argv[at + 1] : undefined;
  const rest = argv.filter((_, i) => i !== at && i !== at + 1);
  const file = rest[0];
  if (tag === undefined || file === undefined || rest.length !== 1) {
    console.error("usage: bun scripts/release/sign-sha256sums.ts --tag <vX.Y.Z> <SHA256SUMS>");
    return 2;
  }
  const keyB64 = process.env["UPDATER_SIGNING_KEY"] ?? "";
  if (keyB64 === "") {
    console.error("::error::UPDATER_SIGNING_KEY is not set; SHA256SUMS.sig is required");
    return 1;
  }
  const sig = signSha256sums(
    tag,
    new Uint8Array(readFileSync(file)),
    new Uint8Array(Buffer.from(keyB64, "base64")),
  );
  writeFileSync(`${file}.sig`, sig);
  console.log(`signed: ${file} for ${tag}`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
