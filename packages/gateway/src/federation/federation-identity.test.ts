import { expect, test } from "bun:test";
import { boxKeypairFromSecretKey } from "../ipc/lan-crypto.ts";
import {
  FEDERATION_IDENTITY_VAULT_KEY,
  loadOrCreateFederationIdentity,
  rotateFederationIdentity,
} from "./federation-identity.ts";

function fakeVault() {
  const store = new Map<string, string>();
  return {
    store,
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => {
      store.set(k, v);
    },
  };
}

test("creates a 32-byte identity on first call and persists it base64", async () => {
  const v = fakeVault();
  const kp = await loadOrCreateFederationIdentity(v);
  expect(kp.secretKey).toHaveLength(32);
  const stored = v.store.get(FEDERATION_IDENTITY_VAULT_KEY);
  expect(stored).toBeDefined();
  expect(Buffer.from(stored ?? "", "base64")).toHaveLength(32);
});

test("returns the SAME keypair on a second call (load path)", async () => {
  const v = fakeVault();
  const a = await loadOrCreateFederationIdentity(v);
  const b = await loadOrCreateFederationIdentity(v);
  expect(Buffer.from(b.publicKey).toString("hex")).toBe(Buffer.from(a.publicKey).toString("hex"));
  expect(Buffer.from(b.secretKey).toString("hex")).toBe(Buffer.from(a.secretKey).toString("hex"));
});

test("regenerates if the stored secret is corrupt (wrong length)", async () => {
  const v = fakeVault();
  await v.set(FEDERATION_IDENTITY_VAULT_KEY, Buffer.from(new Uint8Array(10)).toString("base64"));
  const kp = await loadOrCreateFederationIdentity(v);
  expect(kp.secretKey).toHaveLength(32);
  const again = boxKeypairFromSecretKey(
    new Uint8Array(Buffer.from(v.store.get(FEDERATION_IDENTITY_VAULT_KEY) ?? "", "base64")),
  );
  expect(Buffer.from(again.publicKey).toString("hex")).toBe(
    Buffer.from(kp.publicKey).toString("hex"),
  );
});

test("rotateFederationIdentity replaces a valid identity; the next load returns the new one", async () => {
  const v = fakeVault();
  const old = await loadOrCreateFederationIdentity(v);
  await rotateFederationIdentity(v);
  const next = await loadOrCreateFederationIdentity(v);
  expect(next.secretKey).toHaveLength(32);
  expect(Buffer.from(next.secretKey).toString("hex")).not.toBe(
    Buffer.from(old.secretKey).toString("hex"),
  );
  expect(Buffer.from(next.publicKey).toString("hex")).not.toBe(
    Buffer.from(old.publicKey).toString("hex"),
  );
});
