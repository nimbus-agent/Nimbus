import nacl from "tweetnacl";
import { type RegistryIndex, registryIndexSigningBytes } from "../index-format.ts";

export const encodeBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

export const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
export const KEYPAIR = nacl.sign.keyPair.fromSeed(SEED);
export const ROOT_KEY = encodeBase64(KEYPAIR.publicKey);

export const h = (c: string): string => c.repeat(64);

export function version(id: string, v: string, channel: "stable" | "beta", name: string) {
  return {
    channel,
    name,
    manifest: `extensions/${id}/${v}/manifest.json`,
    manifestSha256: h("a"),
    package: `extensions/${id}/${v}/package.tgz`,
    packageSha256: h("b"),
    packageSizeBytes: 12345,
    entryHash: h("c"),
    publishedAt: "2026-10-18T12:00:00Z",
  };
}

export const PUBKEY_B = encodeBase64(
  nacl.sign.keyPair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => 100 + i)).publicKey,
);

export const unsigned = {
  format: 1 as const,
  rootKey: ROOT_KEY,
  sequence: 42,
  generatedAt: "2026-10-18T12:00:00Z",
  extensions: {
    "acme/deploy": {
      publisher: { id: "acme", key: PUBKEY_B },
      versions: {
        "1.0.0": version("acme/deploy", "1.0.0", "stable", "Zoë Deploy"),
        "1.1.0-beta.1": version("acme/deploy", "1.1.0-beta.1", "beta", "Zoë Deploy"),
      },
    },
  },
};

export function sign(idx: unknown): RegistryIndex {
  const base = idx as Omit<RegistryIndex, "signature">;
  const sig = nacl.sign.detached(registryIndexSigningBytes(base), KEYPAIR.secretKey);
  return { ...base, signature: encodeBase64(sig) };
}

export const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

export type Mutable = {
  extensions: Record<string, { versions: Record<string, Record<string, unknown>> }>;
};
