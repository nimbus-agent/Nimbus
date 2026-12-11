import { describe, expect, test } from "bun:test";
import {
  deleteKeychainItemGuarded,
  type KeychainPrimitives,
  resolveKeychainRefusal,
} from "./darwin-keychain-ops.ts";
import {
  ERR_SEC_AUTH_FAILED,
  ERR_SEC_INTERACTION_NOT_ALLOWED,
  ERR_SEC_ITEM_NOT_FOUND,
} from "./darwin-keychain-status.ts";

type Call = "find" | "reread" | "unlocked" | "default" | "delete" | "release";

/**
 * Fake primitives that record each call; `unlocked: "throw"` makes the lock check throw.
 * `defaultUnlocked` is the default (add target) keychain's state; it defaults to unlocked.
 */
function fake(o: {
  find: { status: number; itemRef: bigint };
  unlocked?: boolean | undefined | "throw" | (boolean | undefined)[];
  /** The re-read's status; a refusal (-25293) by default. */
  reread?: number;
  defaultUnlocked?: boolean | undefined;
  del?: number;
}): { p: KeychainPrimitives; calls: Call[]; released: bigint[] } {
  const calls: Call[] = [];
  const released: bigint[] = [];
  const p: KeychainPrimitives = {
    findItemRef: () => {
      calls.push("find");
      return o.find;
    },
    dataReadStatus: () => {
      calls.push("reread");
      return o.reread ?? ERR_SEC_AUTH_FAILED;
    },
    itemKeychainUnlocked: () => {
      calls.push("unlocked");
      if (o.unlocked === "throw") throw new Error("ffi boom");
      if (Array.isArray(o.unlocked)) return o.unlocked.shift();
      return o.unlocked;
    },
    defaultKeychainUnlocked: () => {
      calls.push("default");
      return "defaultUnlocked" in o ? o.defaultUnlocked : true;
    },
    deleteItem: () => {
      calls.push("delete");
      return o.del ?? 0;
    },
    release: (ref) => {
      calls.push("release");
      released.push(ref);
    },
  };
  return { p, calls, released };
}

const FOUND = { status: 0, itemRef: 42n };
const count = (calls: Call[], c: Call): number => calls.filter((x) => x === c).length;

describe("deleteKeychainItemGuarded", () => {
  test("absent item: no lock check, no delete", () => {
    const { p, calls } = fake({ find: { status: ERR_SEC_ITEM_NOT_FOUND, itemRef: 0n } });
    deleteKeychainItemGuarded(p, "k", "store");
    expect(calls).toEqual(["find"]);
  });

  test("absent item with a non-zero ref releases it, no lock check, no delete", () => {
    const { p, calls, released } = fake({ find: { status: ERR_SEC_ITEM_NOT_FOUND, itemRef: 5n } });
    deleteKeychainItemGuarded(p, "k", "store");
    expect(calls).toEqual(["find", "release"]);
    expect(released).toEqual([5n]);
  });

  test("a locked default keychain refuses with zero deletes", () => {
    const { p, calls } = fake({ find: FOUND, unlocked: true, defaultUnlocked: false });
    expect(() => deleteKeychainItemGuarded(p, "k", "store")).toThrow(
      "Vault store failed (OSStatus -25308)",
    );
    expect(calls).toEqual(["find", "unlocked", "default", "release"]);
  });

  test("an unknown default keychain state refuses with zero deletes", () => {
    const { p, calls } = fake({ find: FOUND, unlocked: true, defaultUnlocked: undefined });
    expect(() => deleteKeychainItemGuarded(p, "k", "store")).toThrow("OSStatus -25308");
    expect(count(calls, "delete")).toBe(0);
    expect(count(calls, "release")).toBe(1);
  });

  test("a locked item keychain refuses before the default keychain is asked", () => {
    const { p, calls } = fake({ find: FOUND, unlocked: false });
    expect(() => deleteKeychainItemGuarded(p, "k", "store")).toThrow("OSStatus -25308");
    expect(calls).toEqual(["find", "unlocked", "release"]);
  });

  test("unlocked item is deleted once and released", () => {
    const { p, calls, released } = fake({ find: FOUND, unlocked: true });
    deleteKeychainItemGuarded(p, "k", "delete");
    expect(calls).toEqual(["find", "unlocked", "default", "delete", "release"]);
    expect(released).toEqual([42n]);
  });

  test("locked item refuses before delete", () => {
    const { p, calls } = fake({ find: FOUND, unlocked: false });
    expect(() => deleteKeychainItemGuarded(p, "k", "store")).toThrow(
      "Vault store failed (OSStatus -25308)",
    );
    expect(calls).not.toContain("delete");
    expect(calls).toContain("release");
  });

  test("unknown lock state refuses the delete and classifies as locked", () => {
    const { p, calls } = fake({ find: FOUND, unlocked: undefined });
    expect(() => deleteKeychainItemGuarded(p, "k", "store")).toThrow(
      `Vault store failed (OSStatus ${String(ERR_SEC_INTERACTION_NOT_ALLOWED)})`,
    );
    expect(calls).not.toContain("delete");
    expect(resolveKeychainRefusal(fake({ find: FOUND, unlocked: undefined }).p, "k", -25293)).toBe(
      "locked",
    );
  });

  test("lookup failure throws with the caller's op, no delete", () => {
    const { p, calls } = fake({ find: { status: ERR_SEC_AUTH_FAILED, itemRef: 0n } });
    expect(() => deleteKeychainItemGuarded(p, "k", "delete")).toThrow(
      "Vault delete failed (OSStatus -25293)",
    );
    expect(calls).toEqual(["find"]);
  });

  test("lookup failure with a non-zero ref releases it", () => {
    const { p, calls, released } = fake({ find: { status: -25293, itemRef: 7n } });
    expect(() => deleteKeychainItemGuarded(p, "k", "delete")).toThrow("OSStatus -25293");
    expect(calls).toEqual(["find", "release"]);
    expect(released).toEqual([7n]);
  });

  test("delete failure releases and throws", () => {
    const { p, calls } = fake({ find: FOUND, unlocked: true, del: -25244 });
    expect(() => deleteKeychainItemGuarded(p, "k", "delete")).toThrow(
      "Vault delete failed (OSStatus -25244)",
    );
    expect(calls).toEqual(["find", "unlocked", "default", "delete", "release"]);
  });

  test("the ref is released exactly once on every path", () => {
    const cases: Array<{
      unlocked?: boolean | undefined;
      defaultUnlocked?: boolean | undefined;
      del?: number;
    }> = [
      { unlocked: false },
      { unlocked: undefined },
      { unlocked: true, defaultUnlocked: false },
      { unlocked: true, defaultUnlocked: undefined },
      { unlocked: true, del: -25244 },
      { unlocked: true },
    ];
    for (const c of cases) {
      const { p, calls } = fake({ find: FOUND, ...c });
      try {
        deleteKeychainItemGuarded(p, "k", "store");
      } catch {
        /* refusals are expected here */
      }
      expect(count(calls, "release")).toBe(1);
    }
  });

  test("a throwing itemKeychainUnlocked still releases the ref", () => {
    const { p, calls } = fake({ find: FOUND, unlocked: "throw" });
    expect(() => deleteKeychainItemGuarded(p, "k", "store")).toThrow("ffi boom");
    expect(count(calls, "release")).toBe(1);
    expect(calls).not.toContain("delete");
  });

  test("a found item with ref 0 is refused, never deleted", () => {
    const { p, calls } = fake({ find: { status: 0, itemRef: 0n }, unlocked: undefined });
    expect(() => deleteKeychainItemGuarded(p, "k", "store")).toThrow("OSStatus -25308");
    expect(calls).not.toContain("delete");
  });
});

describe("resolveKeychainRefusal", () => {
  test("unlocked item is foreign, ref 0 is locked", () => {
    expect(resolveKeychainRefusal(fake({ find: FOUND, unlocked: true }).p, "k", -25293)).toBe(
      "foreign",
    );
    expect(resolveKeychainRefusal(fake({ find: FOUND, unlocked: true }).p, "k", -25308)).toBe(
      "foreign",
    );
    const zero = fake({ find: { status: 0, itemRef: 0n }, unlocked: true });
    expect(resolveKeychainRefusal(zero.p, "k", -25293)).toBe("locked");
    expect(zero.calls).toEqual(["find"]);
  });

  test("a locked keychain or a failed lookup is locked", () => {
    expect(resolveKeychainRefusal(fake({ find: FOUND, unlocked: false }).p, "k", -25293)).toBe(
      "locked",
    );
    const failed = fake({ find: { status: -25293, itemRef: 0n }, unlocked: true });
    expect(resolveKeychainRefusal(failed.p, "k", -25293)).toBe("locked");
    expect(failed.calls).toEqual(["find"]);
  });

  test("a failed lookup that still returned a ref releases it", () => {
    const f = fake({ find: { status: -25293, itemRef: 9n }, unlocked: true });
    expect(resolveKeychainRefusal(f.p, "k", -25293)).toBe("locked");
    expect(f.released).toEqual([9n]);
  });

  test("a refusal is foreign only when the re-read is refused between two unlocked checks", () => {
    const f = fake({ find: FOUND, unlocked: true });
    expect(resolveKeychainRefusal(f.p, "k", -25293)).toBe("foreign");
    expect(f.calls).toEqual(["find", "unlocked", "reread", "unlocked", "release"]);
  });

  test("a keychain that unlocked after the first read is not foreign (the re-read succeeds)", () => {
    const f = fake({ find: FOUND, unlocked: true, reread: 0 });
    expect(resolveKeychainRefusal(f.p, "k", -25293)).toBe("locked");
  });

  test("a keychain that locks again before the second check is not foreign", () => {
    const f = fake({ find: FOUND, unlocked: [true, false] });
    expect(resolveKeychainRefusal(f.p, "k", -25293)).toBe("locked");
  });

  test("a locked keychain is never re-read", () => {
    const f = fake({ find: FOUND, unlocked: false });
    expect(resolveKeychainRefusal(f.p, "k", -25293)).toBe("locked");
    expect(f.calls).not.toContain("reread");
  });

  test("a status that is not a refusal falls back to locked", () => {
    expect(resolveKeychainRefusal(fake({ find: FOUND, unlocked: true }).p, "k", -1)).toBe("locked");
  });

  test("resolveKeychainRefusal releases the ref", () => {
    for (const unlocked of [true, false, undefined, "throw"] as const) {
      const f = fake({ find: FOUND, unlocked });
      try {
        resolveKeychainRefusal(f.p, "k", -25293);
      } catch {
        /* the throwing case propagates */
      }
      expect(count(f.calls, "release")).toBe(1);
      expect(f.released).toEqual([42n]);
    }
  });
});
