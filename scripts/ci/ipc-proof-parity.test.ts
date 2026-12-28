/**
 * The CLI may not import the gateway, and the desktop bridge is Rust, so the proven local
 * channel's shared values exist three times (design `2026-12-02-ipc-secret-channel-design.md`
 * §5.2–§5.4). This holds the copies equal: the secret-method lists, the labels, and the crypto on
 * fixed vectors (which the Rust tests must carry verbatim) and random inputs.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as cliCrypto from "../../packages/cli/src/lib/ipc-proof/proof-crypto.ts";
import {
  SECRET_IPC_METHODS as CLI_METHODS,
  needsProvenConnection as cliNeedsProof,
} from "../../packages/cli/src/lib/ipc-proof/secret-ipc-methods.ts";
import * as gwCrypto from "../../packages/gateway/src/ipc/proof/ipc-proof-crypto.ts";
import {
  SECRET_IPC_METHODS as GATEWAY_METHODS,
  needsProvenConnection as gatewayNeedsProof,
} from "../../packages/gateway/src/ipc/proof/secret-ipc-methods.ts";

describe("IPC proof parity (CLI copy vs gateway)", () => {
  test("the secret-method lists are equal", () => {
    expect([...CLI_METHODS].sort()).toEqual([...GATEWAY_METHODS].sort());
    expect(GATEWAY_METHODS.size).toBe(13);
  });

  test("the same methods wait for the proof: the listed ones and all of honeytoken.*", () => {
    const waiting = [...GATEWAY_METHODS, "honeytoken.plant", "honeytoken.status"];
    const others = ["vault.listKeys", "connector.list", "honeytokens.plant"];
    for (const needsProof of [gatewayNeedsProof, cliNeedsProof]) {
      expect([...waiting, ...others].filter(needsProof)).toEqual(waiting);
    }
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

const RUST_SRC = join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "src");
const rust = (file: string): string => readFileSync(join(RUST_SRC, file), "utf8");

/** S1's fixed vectors (computed independently in Python): key 0..31, nonces 32..63 and 64..95. */
const seq = (start: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => start + i);
const VECTOR_SERVER_PROOF = "48f387e1034272dbbb6114055bd8b62515c11605760bb982a117c52bf9458eb8";
const VECTOR_CLIENT_PROOF = "8411e0574e5107a07a3d61bd88a19d320b21ed1be58a6a10309dfadfcaa72a09";
const KEY_FILE_VECTORS = [
  ["/run/user/1000/nimbus-gateway.sock", "linux", "ipc-proof-0eb3b2fc3e3374dc.key"],
  [String.raw`\\.\pipe\nimbus-gateway`, "win32", "ipc-proof-cc8c33c3b314ce21.key"],
] as const;

describe("IPC proof parity (fixed vectors, every copy)", () => {
  test("both TypeScript copies give the fixed proofs and key-file names", () => {
    const [k, c, sn] = [seq(0), seq(32), seq(64)];
    for (const lib of [gwCrypto, cliCrypto]) {
      expect(lib.toHex(lib.computeProof(k, lib.PROOF_LABEL_SERVER, c, sn))).toBe(
        VECTOR_SERVER_PROOF,
      );
      expect(lib.toHex(lib.computeProof(k, lib.PROOF_LABEL_CLIENT, c, sn))).toBe(
        VECTOR_CLIENT_PROOF,
      );
      for (const [sock, platform, name] of KEY_FILE_VECTORS) {
        expect(lib.proofKeyFileName(sock, platform)).toBe(name);
      }
    }
  });
});

describe("IPC proof parity (desktop bridge, Rust)", () => {
  test("the bridge's secret-method list equals the gateway's", () => {
    const src = rust("ipc_proof.rs");
    const block = /pub const SECRET_IPC_METHODS: &\[&str\] = &\[([^\]]*)\]/.exec(src)?.[1];
    expect(block).toBeDefined();
    const names = [...(block ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual([...GATEWAY_METHODS].sort());
  });

  test("the bridge's labels equal the gateway's", () => {
    const src = rust("ipc_proof.rs");
    const label = (name: string): string | undefined =>
      new RegExp(`pub const ${name}: &str = "([^"]*)";`).exec(src)?.[1];
    expect(label("PROOF_LABEL_SERVER")).toBe(gwCrypto.PROOF_LABEL_SERVER);
    expect(label("PROOF_LABEL_CLIENT")).toBe(gwCrypto.PROOF_LABEL_CLIENT);
  });

  test("the bridge's tests carry the same fixed vectors", () => {
    const proofTests = rust("ipc_proof_tests.rs");
    // `cargo fmt` may wrap the value onto its own line.
    const rustConst = (name: string): string | undefined =>
      new RegExp(String.raw`const ${name}: &str =\s*"([0-9a-f]{64})";`).exec(proofTests)?.[1];
    expect(rustConst("VECTOR_SERVER_PROOF")).toBe(VECTOR_SERVER_PROOF);
    expect(rustConst("VECTOR_CLIENT_PROOF")).toBe(VECTOR_CLIENT_PROOF);
    const endpointTests = rust("gateway_endpoint_tests.rs");
    for (const [, , name] of KEY_FILE_VECTORS) expect(endpointTests).toContain(`"${name}"`);
  });
});
