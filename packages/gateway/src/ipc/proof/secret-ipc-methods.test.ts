import { describe, expect, test } from "bun:test";
import { SECRET_IPC_METHODS } from "./secret-ipc-methods.ts";

describe("SECRET_IPC_METHODS", () => {
  test("is exactly the ten secret-carrying methods of the design (§4)", () => {
    expect([...SECRET_IPC_METHODS].sort()).toEqual([
      "clip.pair",
      "connector.auth",
      "extension.credentialSet",
      "lan.openPairingWindow",
      "scim.setToken",
      "teamvault.put",
      "toolgen.create",
      "toolgen.credentialSet",
      "vault.get",
      "vault.set",
    ]);
  });

  test("never names the handshake itself: a client would have to prove before it could prove", () => {
    expect(SECRET_IPC_METHODS.has("session.prove")).toBe(false);
    expect(SECRET_IPC_METHODS.has("session.proveClient")).toBe(false);
    for (const m of SECRET_IPC_METHODS) expect(m.startsWith("session.")).toBe(false);
  });
});
