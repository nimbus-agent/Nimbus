import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";
import { PolicyStore } from "./policy-store.ts";
import { trustAnchorPubkey } from "./policy-trust.ts";

function freshStore(): PolicyStore {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return new PolicyStore(db);
}

describe("trustAnchorPubkey", () => {
  test("validates 32-byte base64 and pins", () => {
    const store = freshStore();
    const pubkey = encodeBase64(generateEd25519Keypair().pubkey); // real 32-byte key
    trustAnchorPubkey(store, pubkey, 5);
    expect(store.getAnchorPubkey()).toBe(pubkey);
  });
  test("rejects a non-base64 / nonsense key", () => {
    expect(() => trustAnchorPubkey(freshStore(), "!!!not base64!!!", 5)).toThrow();
  });
  test("rejects a valid-base64 key of the wrong length", () => {
    expect(() => trustAnchorPubkey(freshStore(), encodeBase64(new Uint8Array(16)), 5)).toThrow();
  });
  test("rejects a key the base64 decoder throws on", () => {
    expect(() => trustAnchorPubkey(freshStore(), undefined as unknown as string, 5)).toThrow(
      "policy trust: pubkey is not valid base64",
    );
  });
});
