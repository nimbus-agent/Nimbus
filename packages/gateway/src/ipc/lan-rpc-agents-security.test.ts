import { describe, expect, test } from "bun:test";

import { checkLanMethodAllowed } from "./lan-rpc.ts";

describe("agents.security over LAN", () => {
  test("is refused as a full-method entry; agents.excellence is still admitted", () => {
    for (const writeAllowed of [true, false]) {
      expect(() => checkLanMethodAllowed("agents.security", { peerId: "p", writeAllowed })).toThrow(
        /not callable over LAN/,
      );
      expect(() =>
        checkLanMethodAllowed("agents.excellence", { peerId: "p", writeAllowed }),
      ).not.toThrow();
    }
  });
});

describe("agents.depsUpdate over LAN", () => {
  test("is refused as a full-method entry, read-only peers and write peers alike", () => {
    for (const writeAllowed of [true, false]) {
      expect(() =>
        checkLanMethodAllowed("agents.depsUpdate", { peerId: "p", writeAllowed }),
      ).toThrow(/not callable over LAN/);
    }
  });
});
