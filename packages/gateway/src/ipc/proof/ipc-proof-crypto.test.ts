import { describe, expect, test } from "bun:test";

import {
  computeProof,
  newNonce,
  PROOF_LABEL_CLIENT,
  PROOF_LABEL_SERVER,
  parseHex32,
  proofKeyFileName,
  proofMatches,
  toHex,
} from "./ipc-proof-crypto.ts";

// Fixed vectors computed independently with Python's hmac/hashlib (2026-12-02), never from this
// implementation: the CLI's copy and the desktop bridge's Rust code pin the same bytes.
const K = Uint8Array.from({ length: 32 }, (_, i) => i);
const C = Uint8Array.from({ length: 32 }, (_, i) => 32 + i);
const S = Uint8Array.from({ length: 32 }, (_, i) => 64 + i);

describe("IPC proof crypto", () => {
  test("server and client proofs match the fixed vectors", () => {
    expect(toHex(computeProof(K, PROOF_LABEL_SERVER, C, S))).toBe(
      "48f387e1034272dbbb6114055bd8b62515c11605760bb982a117c52bf9458eb8",
    );
    expect(toHex(computeProof(K, PROOF_LABEL_CLIENT, C, S))).toBe(
      "8411e0574e5107a07a3d61bd88a19d320b21ed1be58a6a10309dfadfcaa72a09",
    );
  });

  test("the two labels give different proofs, so one side's proof never passes as the other's", () => {
    expect(toHex(computeProof(K, PROOF_LABEL_SERVER, C, S))).not.toBe(
      toHex(computeProof(K, PROOF_LABEL_CLIENT, C, S)),
    );
  });

  test("parseHex32 accepts only 64 lowercase hex chars", () => {
    expect(parseHex32("ab".repeat(32))).toHaveLength(32);
    expect(parseHex32("ab".repeat(32))?.[0]).toBe(0xab);
    for (const bad of [
      "",
      "ab".repeat(31),
      "ab".repeat(33),
      "AB".repeat(32),
      "zz".repeat(32),
      `${"ab".repeat(32)}\n`,
      ` ${"ab".repeat(31)}a`,
      42,
      null,
      undefined,
      { hex: "ab" },
    ]) {
      expect(parseHex32(bad)).toBeUndefined();
    }
  });

  test("toHex round-trips through parseHex32", () => {
    const n = newNonce();
    expect(n).toHaveLength(32);
    expect(parseHex32(toHex(n))).toEqual(n);
  });

  test("nonces are fresh", () => {
    expect(toHex(newNonce())).not.toBe(toHex(newNonce()));
  });

  test("key file name is keyed by socket path, case-folded on Windows", () => {
    expect(proofKeyFileName("/run/user/1000/nimbus-gateway.sock", "linux")).toBe(
      "ipc-proof-0eb3b2fc3e3374dc.key",
    );
    expect(proofKeyFileName(String.raw`\\.\pipe\nimbus-gateway`, "win32")).toBe(
      "ipc-proof-cc8c33c3b314ce21.key",
    );
    expect(proofKeyFileName(String.raw`\\.\PIPE\Nimbus-Gateway`, "win32")).toBe(
      "ipc-proof-cc8c33c3b314ce21.key",
    );
    // POSIX paths are case-sensitive, so case is kept there.
    expect(proofKeyFileName("/run/user/1000/NIMBUS-gateway.sock", "linux")).not.toBe(
      "ipc-proof-0eb3b2fc3e3374dc.key",
    );
  });

  test("proofMatches is true only for identical bytes", () => {
    const a = computeProof(K, PROOF_LABEL_SERVER, C, S);
    expect(proofMatches(a, Uint8Array.from(a))).toBe(true);
    for (let i = 0; i < a.length; i += 7) {
      const b = Uint8Array.from(a);
      b[i] = (b[i] ?? 0) ^ 1;
      expect(proofMatches(a, b)).toBe(false);
    }
    expect(proofMatches(a, a.subarray(0, 31))).toBe(false);
    expect(proofMatches(a, new Uint8Array(0))).toBe(false);
  });
});
