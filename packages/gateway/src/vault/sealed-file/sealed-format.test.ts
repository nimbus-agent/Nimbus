import { afterAll, describe, expect, test } from "bun:test";
import { hkdfSync, randomBytes } from "node:crypto";

import { aesGcmEncrypt } from "../../util/aes-gcm.ts";
import { _addTestKdfProfile } from "../../util/argon2-kdf.ts";
import {
  encodeSealedFile,
  newSealedHandle,
  openSealedFile,
  parseSealedFile,
  SealedVaultUnreadableError,
} from "./sealed-format.ts";

const key = (): Uint8Array => new Uint8Array(randomBytes(32));
const ENTRIES = new Map([
  ["github.pat", "ghp_secret-value"],
  ["slack.token", "ünï\ncode"],
]);

function sealed(k: Uint8Array, entries = ENTRIES): Record<string, unknown> {
  return JSON.parse(encodeSealedFile(newSealedHandle(k), entries)) as Record<string, unknown>;
}

describe("sealed file format", () => {
  test("round-trips, and shows neither a value nor a name", () => {
    const k = key();
    const text = encodeSealedFile(newSealedHandle(k), ENTRIES);
    expect(text).not.toContain("ghp_secret-value");
    expect(text).not.toContain("github");
    expect([...openSealedFile(text, k).entries]).toEqual([...ENTRIES]);
  });

  test("a rewrite uses a fresh nonce and still opens with the same key", () => {
    const k = key();
    const { handle } = openSealedFile(encodeSealedFile(newSealedHandle(k), ENTRIES), k);
    const [a, b] = [encodeSealedFile(handle, ENTRIES), encodeSealedFile(handle, ENTRIES)];
    expect(parseSealedFile(a).blob.iv).not.toBe(parseSealedFile(b).blob.iv);
    expect(openSealedFile(b, k).entries.size).toBe(2);
  });

  test("another key does not open it", () => {
    expect(() => openSealedFile(JSON.stringify(sealed(key())), key())).toThrow(
      /key or passphrase is not the one it was made with, or the file was changed/,
    );
  });

  test("the wrap and the blob cannot be taken from different files, nor the salt changed", () => {
    const k = key();
    const [a, b] = [sealed(k), sealed(k)];
    for (const mixed of [
      { ...a, blob: b["blob"] },
      { ...a, wrap: b["wrap"] },
      { ...a, salt: b["salt"] },
    ]) {
      expect(() => openSealedFile(JSON.stringify(mixed), k)).toThrow(SealedVaultUnreadableError);
    }
  });

  test("every malformed shape is refused, without quoting the file", () => {
    const good = sealed(key());
    const wrap = good["wrap"] as Record<string, unknown>;
    const shapes: unknown[] = [
      null,
      [],
      "x",
      { ...good, version: 0 },
      { ...good, source: "passphrase" },
      { ...good, source: "tpm" },
      { ...good, salt: "AAAA" },
      { ...good, salt: 3 },
      { ...good, wrap: { ...wrap, iv: "" } },
      { ...good, wrap: { ...wrap, ct: "not base64!" } },
      { ...good, blob: undefined },
      { ...good, blob: { ...(good["blob"] as object), ct: "AAAA" } },
    ];
    for (const s of shapes) {
      expect(() => parseSealedFile(JSON.stringify(s))).toThrow(/damaged/);
    }
    expect(() => parseSealedFile("{ghp_secret")).toThrow(/^The sealed vault file is damaged[^{]*$/);
  });

  test("a newer format says to update", () => {
    expect(() => parseSealedFile(JSON.stringify({ ...sealed(key()), version: 2 }))).toThrow(
      /newer Nimbus/,
    );
  });

  test("a file from the first version of the format still opens", () => {
    // Written by hand from the format's definition: HKDF over key and salt, no Argon2id cost.
    const k = new Uint8Array(32).fill(7);
    const salt = Buffer.alloc(16, 1).toString("base64");
    const ad = (part: string): Uint8Array =>
      new TextEncoder().encode(`nimbus-sealed-vault|1|key-file|${salt}|${part}`);
    const seal = (with_: Uint8Array, text: Uint8Array, part: string) => {
      const iv = new Uint8Array(12).fill(2);
      return {
        iv: Buffer.from(iv).toString("base64"),
        ct: Buffer.from(aesGcmEncrypt(with_, iv, text, ad(part))).toString("base64"),
      };
    };
    const kek = new Uint8Array(
      hkdfSync("sha256", k, Buffer.from(salt, "base64"), "nimbus sealed vault v1 kek", 32),
    );
    const dek = new Uint8Array(32).fill(9);
    const file = {
      version: 1,
      source: "key-file",
      salt,
      wrap: seal(kek, dek, "wrap"),
      blob: seal(dek, new TextEncoder().encode('[["github.pat","v"]]'), "blob"),
    };
    expect([...openSealedFile(JSON.stringify(file), k).entries]).toEqual([["github.pat", "v"]]);
  });

  test("a machine key of the wrong length is refused", () => {
    expect(() => newSealedHandle(new Uint8Array(31))).toThrow(/key length/);
  });

  test("a blob holding a malformed key name is refused", () => {
    const k = key();
    const text = encodeSealedFile(newSealedHandle(k), new Map([["NOT A KEY", "v"]]));
    expect(() => openSealedFile(text, k)).toThrow(/damaged/);
  });
});

describe("a store that opens with a passphrase", () => {
  const FAST = { t: 1, m: 64, p: 1 };
  afterAll(_addTestKdfProfile(FAST));
  const pass = (s: string) => ({ passphrase: new TextEncoder().encode(s) });
  const text = encodeSealedFile(newSealedHandle(pass("correct horse battery"), FAST), ENTRIES);
  const parsed = (): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>;

  test("round-trips, and the bytes must be exactly the ones typed", () => {
    expect([...openSealedFile(text, pass("correct horse battery")).entries]).toEqual([...ENTRIES]);
    for (const near of [
      "correct horse battery ",
      "Correct horse battery",
      "correct horse batter",
    ]) {
      expect(() => openSealedFile(text, pass(near))).toThrow(/passphrase is not the one/);
    }
    const composed = encodeSealedFile(newSealedHandle(pass("caf\u00e9"), FAST), ENTRIES);
    expect(() => openSealedFile(composed, pass("cafe\u0301"))).toThrow(/passphrase is not the one/);
  });

  test("a cost Nimbus does not write is refused before anything is derived", () => {
    const started = performance.now();
    for (const kdf of [undefined, null, {}, { ...FAST, t: "1" }, { t: 1, m: 2 ** 31, p: 1 }]) {
      expect(() => openSealedFile(JSON.stringify({ ...parsed(), kdf }), pass("x"))).toThrow(
        /damaged/,
      );
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("the cost is bound to the file: another accepted one does not open it", () => {
    const undo = _addTestKdfProfile({ t: 2, m: 64, p: 1 });
    try {
      const other = JSON.stringify({ ...parsed(), kdf: { t: 2, m: 64, p: 1 } });
      expect(() => openSealedFile(other, pass("correct horse battery"))).toThrow(/did not open/);
    } finally {
      undo();
    }
  });

  test("the wrong kind of key is named, not reported as a wrong key", () => {
    expect(() => openSealedFile(text, key())).toThrow(/made with a passphrase.*names a key/);
    const machine = encodeSealedFile(newSealedHandle(key()), ENTRIES);
    expect(() => openSealedFile(machine, pass("x"))).toThrow(/made with a key.*names a passphrase/);
  });
});
