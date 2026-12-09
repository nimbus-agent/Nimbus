import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSignature,
  main,
  parsePublicKey,
  parseSignature,
  pubkeyFromConf,
  signedVersion,
} from "./verify-updater-signature.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "updater-sig");
const ARTIFACT = join(FIXTURES, "artifact.bin");
const CONF = join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "tauri.conf.json");

/** A minisign key built in the test, so every tampering case can be signed on demand. */
function makeKey(keyId: Buffer) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const pubBody = Buffer.concat([Buffer.from("Ed", "latin1"), keyId, raw]).toString("base64");
  const pubText = `untrusted comment: minisign public key\n${pubBody}\n`;
  return { privateKey, pubB64: Buffer.from(pubText).toString("base64") };
}

function makeSig(
  privateKey: KeyObject,
  keyId: Buffer,
  artifact: Buffer,
  comment: string,
  algorithm: "ED" | "Ed" = "ED",
): string {
  const msg = algorithm === "ED" ? createHash("blake2b512").update(artifact).digest() : artifact;
  const s = sign(null, msg, privateKey);
  const body = Buffer.concat([Buffer.from(algorithm, "latin1"), keyId, s]).toString("base64");
  const global = sign(null, Buffer.concat([s, Buffer.from(comment)]), privateKey).toString(
    "base64",
  );
  const text = `untrusted comment: test\n${body}\ntrusted comment: ${comment}\n${global}\n`;
  return Buffer.from(text).toString("base64");
}

const ID = Buffer.from("0102030405060708", "hex");
const FILE = Buffer.from("an update artifact");
const COMMENT = "timestamp:1\tfile:x\tversion:2.0.0";

describe("a signature tauri build wrote (interop fixture)", () => {
  test("verifies against its key and version", () => {
    const pub = parsePublicKey(readFileSync(join(FIXTURES, "test.key.pub"), "utf8"));
    const sig = parseSignature(readFileSync(`${ARTIFACT}.sig`, "utf8"));
    expect(sig.algorithm).toBe("ED");
    expect(checkSignature(pub, sig, readFileSync(ARTIFACT), "1.2.3")).toBeNull();
  });

  test("fails for another version", () => {
    const pub = parsePublicKey(readFileSync(join(FIXTURES, "test.key.pub"), "utf8"));
    const sig = parseSignature(readFileSync(`${ARTIFACT}.sig`, "utf8"));
    expect(checkSignature(pub, sig, readFileSync(ARTIFACT), "1.2.4")).toBe(
      "signed for version 1.2.3, expected 1.2.4",
    );
  });

  test("fails against the app's pinned key, naming both key ids", () => {
    const pub = parsePublicKey(pubkeyFromConf(readFileSync(CONF, "utf8")));
    const sig = parseSignature(readFileSync(`${ARTIFACT}.sig`, "utf8"));
    expect(checkSignature(pub, sig, readFileSync(ARTIFACT), "1.2.3")).toBe(
      "signed by key BA442C34430155CF, but the app pins key 57D9C10D16D1369A",
    );
  });
});

describe("checkSignature", () => {
  const { privateKey, pubB64 } = makeKey(ID);
  const pub = parsePublicKey(pubB64);

  test.each(["ED", "Ed"] as const)("accepts a good %s signature", (alg) => {
    const sig = parseSignature(makeSig(privateKey, ID, FILE, COMMENT, alg));
    expect(checkSignature(pub, sig, FILE, "2.0.0")).toBeNull();
  });

  test("rejects a changed file", () => {
    const sig = parseSignature(makeSig(privateKey, ID, FILE, COMMENT));
    expect(checkSignature(pub, sig, Buffer.from("another file"), "2.0.0")).toBe(
      "the signature does not match the file",
    );
  });

  test("rejects a trusted comment changed after signing (the version swap)", () => {
    const good = Buffer.from(makeSig(privateKey, ID, FILE, COMMENT), "base64").toString();
    const forged = good.replace("version:2.0.0", "version:9.0.0");
    const sig = parseSignature(Buffer.from(forged).toString("base64"));
    expect(checkSignature(pub, sig, FILE, "9.0.0")).toBe(
      "the trusted comment's signature does not match",
    );
  });

  test("rejects a signature without a version", () => {
    const sig = parseSignature(makeSig(privateKey, ID, FILE, "timestamp:1\tfile:x"));
    expect(checkSignature(pub, sig, FILE, "2.0.0")).toBe(
      "signed for version (none), expected 2.0.0",
    );
  });

  test("rejects another key with the same id", () => {
    const other = makeKey(ID);
    const sig = parseSignature(makeSig(other.privateKey, ID, FILE, COMMENT));
    expect(checkSignature(pub, sig, FILE, "2.0.0")).toBe("the signature does not match the file");
  });
});

describe("parsing", () => {
  test("the pinned public key is a minisign Ed25519 key", () => {
    const pub = parsePublicKey(pubkeyFromConf(readFileSync(CONF, "utf8")));
    expect(pub.key.length).toBe(32);
  });

  test("rejects malformed input", () => {
    expect(() => parsePublicKey("not base64!")).toThrow("not base64");
    expect(() => parsePublicKey(Buffer.from("hello").toString("base64"))).toThrow(
      "not a minisign public key",
    );
    expect(() => parseSignature(Buffer.from("a\nb").toString("base64"))).toThrow(
      "not a minisign signature",
    );
    expect(() => pubkeyFromConf("{}")).toThrow("no plugins.updater.pubkey");
  });

  test("signedVersion reads only the version field", () => {
    expect(signedVersion("timestamp:1\tfile:a.tar.gz\tversion:1.2.3")).toBe("1.2.3");
    expect(signedVersion("timestamp:1\tfile:version:9.9.9")).toBeUndefined();
  });
});

describe("main", () => {
  test("exits 0 for a good artifact and 1 for a wrong version, 2 for bad usage", () => {
    const pubFile = join(FIXTURES, "test.key.pub");
    expect(main(["--file", ARTIFACT, "--version", "1.2.3", "--pubkey", pubFile])).toBe(0);
    expect(main(["--file", ARTIFACT, "--version", "1.2.4", "--pubkey", pubFile])).toBe(1);
    expect(main(["--file", ARTIFACT])).toBe(2);
  });

  test("reads the key from a tauri.conf.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "updater-sig-"));
    try {
      const { privateKey, pubB64 } = makeKey(ID);
      const conf = join(dir, "tauri.conf.json");
      writeFileSync(conf, JSON.stringify({ plugins: { updater: { pubkey: pubB64 } } }));
      const file = join(dir, "app.tar.gz");
      writeFileSync(file, FILE);
      writeFileSync(`${file}.sig`, makeSig(privateKey, ID, FILE, COMMENT));
      expect(main(["--file", file, "--version", "2.0.0", "--conf", conf])).toBe(0);
      expect(main(["--file", file, "--version", "2.0.0"])).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
