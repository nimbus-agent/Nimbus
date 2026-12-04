import { describe, expect, test } from "bun:test";
import { SECRET_IPC_METHODS } from "./secret-ipc-methods.ts";

describe("SECRET_IPC_METHODS", () => {
  test("is exactly the thirteen secret-carrying methods (§4, plus the S4 sweep)", () => {
    expect([...SECRET_IPC_METHODS].sort()).toEqual([
      "clip.pair",
      "connector.auth",
      "data.export",
      "data.import",
      "extension.credentialSet",
      "federation.pair",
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
