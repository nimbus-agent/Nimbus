/**
 * The CLI may not import the gateway, so the proven local channel's shared values are duplicated
 * (design `2026-12-02-ipc-secret-channel-design.md` §5.2–§5.4). This holds the two copies equal:
 * the secret-method lists, and the crypto on fixed and random inputs.
 */
import { describe, expect, test } from "bun:test";

import * as cliCrypto from "../../packages/cli/src/lib/ipc-proof/proof-crypto.ts";
import { SECRET_IPC_METHODS as CLI_METHODS } from "../../packages/cli/src/lib/ipc-proof/secret-ipc-methods.ts";
import * as gwCrypto from "../../packages/gateway/src/ipc/proof/ipc-proof-crypto.ts";
import { SECRET_IPC_METHODS as GATEWAY_METHODS } from "../../packages/gateway/src/ipc/proof/secret-ipc-methods.ts";

describe("IPC proof parity (CLI copy vs gateway)", () => {
  test("the secret-method lists are equal", () => {
    expect([...CLI_METHODS].sort()).toEqual([...GATEWAY_METHODS].sort());
    expect(GATEWAY_METHODS.size).toBe(10);
  });

  test("labels are equal", () => {
    expect(cliCrypto.PROOF_LABEL_SERVER).toBe(gwCrypto.PROOF_LABEL_SERVER);
    expect(cliCrypto.PROOF_LABEL_CLIENT).toBe(gwCrypto.PROOF_LABEL_CLIENT);
  });

  test("proofs and key-file names agree on random inputs", () => {
    for (let i = 0; i < 50; i++) {
      const k = gwCrypto.newNonce();
      const c = gwCrypto.newNonce();
      const s = gwCrypto.newNonce();
      for (const label of [gwCrypto.PROOF_LABEL_SERVER, gwCrypto.PROOF_LABEL_CLIENT]) {
        expect(cliCrypto.toHex(cliCrypto.computeProof(k, label, c, s))).toBe(
          gwCrypto.toHex(gwCrypto.computeProof(k, label, c, s)),
        );
      }
      const sock = `/run/user/${i}/nimbus-gateway.sock`;
      for (const p of ["linux", "darwin", "win32"] as const) {
        expect(cliCrypto.proofKeyFileName(sock, p)).toBe(gwCrypto.proofKeyFileName(sock, p));
        expect(cliCrypto.proofKeyFileName(sock.toUpperCase(), p)).toBe(
          gwCrypto.proofKeyFileName(sock.toUpperCase(), p),
        );
      }
    }
  });

  test("hex parsing agrees", () => {
    for (const v of ["ab".repeat(32), "AB".repeat(32), "", "zz".repeat(32), 7, null]) {
      expect(cliCrypto.parseHex32(v)).toEqual(gwCrypto.parseHex32(v));
    }
  });
});
