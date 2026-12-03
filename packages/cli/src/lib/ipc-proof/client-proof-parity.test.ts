/**
 * `@nimbus-dev/client` (0.20+) carries its own copy of the gateway proof, for SDK users who call
 * `connectorAuth()`. This holds it equal to the CLI's copy, which `scripts/ci/ipc-proof-parity.test.ts`
 * holds equal to the gateway's — so all three agree. Lives in the CLI package because the client
 * is a CLI dependency, not resolvable from `scripts/`.
 */
import { describe, expect, test } from "bun:test";
import * as client from "@nimbus-dev/client";

import * as cli from "./proof-crypto.ts";
import { SECRET_IPC_METHODS as CLI_METHODS } from "./secret-ipc-methods.ts";

const seq = (start: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => start + i);
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

describe("IPC proof parity (CLI copy vs @nimbus-dev/client)", () => {
  test("the secret-method lists are equal", () => {
    expect([...client.SECRET_IPC_METHODS].sort()).toEqual([...CLI_METHODS].sort());
  });

  test("labels are equal", () => {
    expect(client.PROOF_LABEL_SERVER).toBe(cli.PROOF_LABEL_SERVER);
    expect(client.PROOF_LABEL_CLIENT).toBe(cli.PROOF_LABEL_CLIENT);
  });

  test("proofs agree on S1's fixed vectors and on random inputs", () => {
    const fixed: [Uint8Array, Uint8Array, Uint8Array] = [seq(0), seq(32), seq(64)];
    const inputs = [
      fixed,
      ...Array.from(
        { length: 20 },
        () => [cli.newNonce(), cli.newNonce(), cli.newNonce()] as const,
      ),
    ];
    for (const [k, c, s] of inputs) {
      for (const label of [cli.PROOF_LABEL_SERVER, cli.PROOF_LABEL_CLIENT]) {
        expect(hex(client.computeProof(k, label, c, s))).toBe(
          cli.toHex(cli.computeProof(k, label, c, s)),
        );
      }
    }
    expect(hex(client.computeProof(seq(0), client.PROOF_LABEL_SERVER, seq(32), seq(64)))).toBe(
      "48f387e1034272dbbb6114055bd8b62515c11605760bb982a117c52bf9458eb8",
    );
  });

  test("key-file names and hex parsing agree", () => {
    for (const sock of [
      "/run/user/1000/nimbus-gateway.sock",
      String.raw`\\.\PIPE\Nimbus-Gateway`,
    ]) {
      for (const p of ["linux", "darwin", "win32"] as const) {
        expect(client.proofKeyFileName(sock, p)).toBe(cli.proofKeyFileName(sock, p));
      }
    }
    for (const v of ["ab".repeat(32), "AB".repeat(32), "", 7, null]) {
      expect(client.parseHex32(v)).toEqual(cli.parseHex32(v));
    }
  });
});
