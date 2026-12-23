import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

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
      /key is not the one it was made with, or the file was changed/,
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

  test("a machine key of the wrong length is refused", () => {
    expect(() => newSealedHandle(new Uint8Array(31))).toThrow(/key length/);
  });

  test("a blob holding a malformed key name is refused", () => {
    const k = key();
    const text = encodeSealedFile(newSealedHandle(k), new Map([["NOT A KEY", "v"]]));
    expect(() => openSealedFile(text, k)).toThrow(/damaged/);
  });
});
