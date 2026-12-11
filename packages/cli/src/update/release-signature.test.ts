import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";

import {
  checksumFor,
  sha256Hex,
  sha256sumsSignedDigest,
  verifySha256sumsSignature,
} from "./release-signature.ts";

function keypair(): { publicB64: string; signTag: (tag: string, sums: Uint8Array) => string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return {
    publicB64: Buffer.from(der.subarray(der.length - 32)).toString("base64"),
    signTag: (tag, sums) =>
      sign(null, sha256sumsSignedDigest(tag, sums), privateKey).toString("base64"),
  };
}

const SUMS = new TextEncoder().encode(
  `${"a".repeat(64)}  install.sh\n${"b".repeat(64)}  install.ps1\n`,
);

describe("verifySha256sumsSignature", () => {
  test("accepts the signature for the signed tag", () => {
    const k = keypair();
    expect(
      verifySha256sumsSignature("v12.7.0", SUMS, k.signTag("v12.7.0", SUMS), k.publicB64),
    ).toBe(true);
  });

  test("refuses the same signature under another tag (no replay of an older release)", () => {
    const k = keypair();
    const sig = k.signTag("v12.6.0", SUMS);
    expect(verifySha256sumsSignature("v99.0.0", SUMS, sig, k.publicB64)).toBe(false);
  });

  test("refuses changed checksums, another key and malformed input", () => {
    const k = keypair();
    const other = keypair();
    const sig = k.signTag("v1.0.0", SUMS);
    const changed = new Uint8Array(SUMS);
    changed[0] = 0x63;
    expect(verifySha256sumsSignature("v1.0.0", changed, sig, k.publicB64)).toBe(false);
    expect(verifySha256sumsSignature("v1.0.0", SUMS, sig, other.publicB64)).toBe(false);
    expect(verifySha256sumsSignature("v1.0.0", SUMS, "not-base64!", k.publicB64)).toBe(false);
    expect(verifySha256sumsSignature("v1.0.0", SUMS, sig, "AAAA")).toBe(false);
  });

  test("tolerates the trailing newline a .sig file may carry", () => {
    const k = keypair();
    expect(
      verifySha256sumsSignature("v1.0.0", SUMS, `${k.signTag("v1.0.0", SUMS)}\n`, k.publicB64),
    ).toBe(true);
  });
});

describe("checksumFor", () => {
  const text = new TextDecoder().decode(SUMS);

  test("finds the one line for a name, in text or binary mode", () => {
    expect(checksumFor(text, "install.sh")).toBe("a".repeat(64));
    expect(checksumFor(`${"c".repeat(64)} *install.sh\n`, "install.sh")).toBe("c".repeat(64));
  });

  test("refuses a missing name, a duplicate and a near miss", () => {
    expect(() => checksumFor(text, "install.bat")).toThrow("nowhere");
    expect(() => checksumFor(`${text}${"d".repeat(64)}  install.sh\n`, "install.sh")).toThrow(
      "2 times",
    );
    expect(() => checksumFor(`${"e".repeat(64)}  Install.sh\n`, "install.sh")).toThrow();
    expect(() => checksumFor(`${"f".repeat(63)}  install.sh\n`, "install.sh")).toThrow();
  });

  test("sha256Hex is the lowercase hex digest", () => {
    expect(sha256Hex(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });
});
