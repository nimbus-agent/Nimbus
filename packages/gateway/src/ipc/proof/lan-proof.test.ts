import { describe, expect, test } from "bun:test";

import { checkLanMethodAllowed, LanError } from "../lan-rpc.ts";

describe("the proven local channel over LAN", () => {
  test("the local proof handshake is forbidden over LAN, even to a write-allowed peer", () => {
    for (const writeAllowed of [false, true]) {
      for (const m of ["session.prove", "session.proveClient"]) {
        expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed })).toThrow(LanError);
      }
    }
  });
});
