import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import {
  deleteKeychainItemGuarded,
  type KeychainPrimitives,
} from "../vault/darwin-keychain-ops.ts";

const DARWIN = "packages/gateway/src/vault/darwin.ts";
const OPS = "packages/gateway/src/vault/darwin-keychain-ops.ts";
const GUARD_NEEDLE = "function deleteKeychainItemGuarded(";

/** Index just past the bracket that closes the one opening at `open` (`(`/`)` or `{`/`}`). */
function matchClose(src: string, open: number, o: string, c: string): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === o) depth++;
    else if (src[i] === c && --depth === 0) return i + 1;
  }
  throw new Error(`functionBody: unbalanced ${o}${c} from ${String(open)}`);
}

/** Index of the `{` that opens the body, scanning from `i` past a return type at `<>`/`()` depth 0. */
function bodyOpen(src: string, from: number): number {
  let i = from;
  while (/\s/.test(src[i] ?? "")) i++;
  if (src[i] === ":") {
    i++;
    while (/\s/.test(src[i] ?? "")) i++;
    if (src[i] === "{") i = matchClose(src, i, "{", "}");
  }
  let depth = 0;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === "<" || ch === "(") depth++;
    else if (ch === ")" || (ch === ">" && src[i - 1] !== "=")) depth--;
    else if (ch === "{" && depth === 0) return i;
  }
  throw new Error("functionBody: no body found");
}

/**
 * The `{ … }` body of the function whose declaration starts with `needle` (which must end in `(`).
 * Steps over the parameter list and any return type, including an inline object type, first.
 */
function functionBody(src: string, needle: string): string {
  if (!needle.endsWith("(")) throw new Error(`functionBody: needle must end in "(": ${needle}`);
  const at = src.indexOf(needle);
  if (at < 0) throw new Error(`functionBody: needle not found: ${needle}`);
  const paramsEnd = matchClose(src, at + needle.length - 1, "(", ")");
  const open = bodyOpen(src, paramsEnd);
  return src.slice(open, matchClose(src, open, "{", "}"));
}

/**
 * The I64 order pin: inside the guard's BODY, the item's keychain check, then the default
 * keychain check, then `deleteItem(`.
 */
function lockCheckPrecedesDelete(opsSrc: string): boolean {
  const body = functionBody(opsSrc, GUARD_NEEDLE);
  const check = body.indexOf("itemKeychainUnlocked(");
  const defaultCheck = body.indexOf("defaultKeychainUnlocked(");
  const del = body.indexOf("deleteItem(");
  return check > -1 && defaultCheck > check && del > defaultCheck;
}

/** `body` with the calls `a` and `b` swapped. */
function swapCalls(body: string, a: string, b: string): string {
  const mark = "\u0000";
  return body.replace(a, mark).replace(b, a).replace(mark, b);
}

function lockedFake(
  item: boolean | undefined,
  defaultKeychain: boolean | undefined,
): { p: KeychainPrimitives; calls: string[] } {
  const calls: string[] = [];
  const p: KeychainPrimitives = {
    findItemRef: () => {
      calls.push("find");
      return { status: 0, itemRef: 1n };
    },
    dataReadStatus: () => {
      calls.push("reread");
      return -25293;
    },
    itemKeychainUnlocked: () => {
      calls.push("unlocked");
      return item;
    },
    defaultKeychainUnlocked: () => {
      calls.push("default");
      return defaultKeychain;
    },
    deleteItem: () => {
      calls.push("delete");
      return 0;
    },
    release: () => {
      calls.push("release");
    },
  };
  return { p, calls };
}

describe("I64 — a Vault item is deleted only after its keychain and the default keychain are checked unlocked", () => {
  test("a locked keychain refuses set's delete before SecKeychainItemDelete", () => {
    const { p, calls } = lockedFake(false, true);
    expect(() => deleteKeychainItemGuarded(p, "github.pat", "store")).toThrow(
      "Vault store failed (OSStatus -25308)",
    );
    expect(calls).not.toContain("delete");
  });

  test("a locked or unknown default (add target) keychain refuses the delete too", () => {
    for (const d of [false, undefined]) {
      const { p, calls } = lockedFake(true, d);
      expect(() => deleteKeychainItemGuarded(p, "github.pat", "store")).toThrow("OSStatus -25308");
      expect(calls).not.toContain("delete");
    }
  });

  test("darwin.ts calls SecKeychainItemDelete exactly once, inside the guarded primitives", async () => {
    const src = stripComments(await read(DARWIN));
    expect(src.match(/SecKeychainItemDelete\(/g)?.length).toBe(1);
    expect(functionBody(src, "function keychainDeleteItem(")).toContain("SecKeychainItemDelete(");
    expect(src).toMatch(/deleteItem: keychainDeleteItem,/);
    expect(src).toMatch(/deleteKeychainItemGuarded\(DARWIN_KEYCHAIN_PRIMITIVES,/);
  });

  test("set and delete both reach the keychain only through deleteKeychainOnly", async () => {
    const src = stripComments(await read(DARWIN));
    expect(src).toContain('this.deleteKeychainOnly(key, "store")');
    expect(src).toContain('this.deleteKeychainOnly(key, "delete")');
    // The primitive's only caller is the guard: no direct `.deleteItem(` call in darwin.ts.
    expect(src).not.toMatch(/\.deleteItem\(/);
    // `keychainDeleteItem` is named twice: its declaration and the primitives table, never called.
    expect(src.match(/\bkeychainDeleteItem\b/g)?.length).toBe(2);
  });

  test("the lock checks read the unlock bit of the item's own keychain and the default one", async () => {
    const src = stripComments(await read(DARWIN));
    const unlocked = functionBody(src, "function keychainItemUnlocked(");
    expect(unlocked).toContain("SecKeychainItemCopyKeychain(");
    expect(unlocked).toContain("unlockBitOfCopiedKeychain(");
    const dflt = functionBody(src, "function keychainDefaultUnlocked(");
    expect(dflt).toContain("SecKeychainCopyDefault(");
    expect(dflt).toContain("unlockBitOfCopiedKeychain(");
    expect(src).toMatch(/defaultKeychainUnlocked: keychainDefaultUnlocked,/);
    const bit = functionBody(src, "function unlockBitOfCopiedKeychain(");
    expect(bit).toContain("SecKeychainGetStatus(");
    expect(bit).toMatch(/& 1\)/);
  });

  test("darwin-keychain-ops checks the lock before deleteItem", async () => {
    // Sliced to the function BODY: the whole file would match the interface declarations first,
    // so a guard that deleted before checking would still pass (Review r1 #3).
    expect(lockCheckPrecedesDelete(stripComments(await read(OPS)))).toBe(true);
  });

  test("the order pin can fail", async () => {
    // The REAL pin, run on copies of the REAL guard body with two of its calls swapped.
    const src = stripComments(await read(OPS));
    const body = functionBody(src, GUARD_NEEDLE);
    const item = "p.itemKeychainUnlocked(itemRef)";
    const dflt = "p.defaultKeychainUnlocked()";
    const del = "p.deleteItem(itemRef)";
    for (const [a, b] of [
      [item, del],
      [dflt, del],
      [item, dflt],
    ] as const) {
      const swapped = swapCalls(body, a, b);
      expect(swapped).not.toBe(body);
      expect(lockCheckPrecedesDelete(src.replace(body, swapped))).toBe(false);
    }
  });

  test("functionBody skips an inline object return type", () => {
    const src =
      "function f(a: { x: number }, { y }: { y: string }): { status: number; ref: bigint } { const r = g(); return r; }";
    expect(functionBody(src, "function f(")).toBe("{ const r = g(); return r; }");
  });

  test("functionBody handles a plain return type and no return type", () => {
    expect(functionBody("function a(): void { x(); }", "function a(")).toBe("{ x(); }");
    expect(functionBody("function b(k) { y(); }", "function b(")).toBe("{ y(); }");
    expect(functionBody("m(k: string): Promise<{ a: 1 }> { z(); }", "m(")).toBe("{ z(); }");
  });

  test("functionBody refuses a needle that does not end in ( and a missing needle", () => {
    expect(() => functionBody("function a() {}", "function a")).toThrow("must end in");
    expect(() => functionBody("function a() {}", "function zz(")).toThrow("not found");
  });

  test("darwin.ts release is a no-op on 0n and the copied keychain ref is released in finally", async () => {
    const src = stripComments(await read(DARWIN));
    // Both lock checks copy a keychain ref through the one helper, which releases it in finally.
    const bit = functionBody(src, "function unlockBitOfCopiedKeychain(");
    expect(bit).toMatch(/finally\s*\{/);
    expect(bit).toMatch(/CFRelease\(/);
    expect(src.match(/unlockBitOfCopiedKeychain\(/g)?.length).toBe(3);
    expect(functionBody(src, "function releaseKeychainRef(")).toMatch(/=== 0n/);
    // The probe's data find goes through the one helper that frees its outputs natively, each
    // at most once and unconditionally, so no release ever repeats and no secret reaches JS.
    const probe = functionBody(src, "probeReadable(");
    expect(probe).toMatch(/keychainDataReadStatus\(key\)/);
    expect(probe).not.toMatch(/\bcatch\b/);
    const reread = functionBody(src, "function keychainDataReadStatus(");
    expect(reread.match(/SecKeychainItemFreeContent\(/g)?.length).toBe(1);
    expect(reread.match(/releaseKeychainRef\(/g)?.length).toBe(1);
    expect(reread).not.toMatch(/readPlainPassword|toString\(/);
    expect(src).not.toContain("freePasswordDataIfPresent");
    expect(src).not.toContain("bestEffortReleaseItemRef");
  });
});
