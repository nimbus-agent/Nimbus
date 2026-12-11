import { describe, expect, test } from "bun:test";

import { RpcMethodError } from "../server/rpc-error.ts";
import {
  computeProof,
  newNonce,
  PROOF_LABEL_CLIENT,
  PROOF_LABEL_SERVER,
  parseHex32,
  proofMatches,
  toHex,
} from "./ipc-proof-crypto.ts";
import { IpcProofSessions } from "./ipc-proof-sessions.ts";

const KEY = newNonce();

function refusedWith(fn: () => unknown, message: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(RpcMethodError);
  expect((caught as RpcMethodError).message).toBe(message);
}

/** Runs the client side of the handshake honestly; returns the client proof it would send. */
function clientSide(
  s: IpcProofSessions,
  id: string,
  key = KEY,
): { clientProof: string; serverOk: boolean } {
  const cn = newNonce();
  const r = s.prove(id, toHex(cn), KEY);
  const sn = parseHex32(r.serverNonce);
  const sp = parseHex32(r.serverProof);
  if (sn === undefined || sp === undefined) throw new Error("bad server reply shape");
  const serverOk = proofMatches(computeProof(key, PROOF_LABEL_SERVER, cn, sn), sp);
  return { clientProof: toHex(computeProof(key, PROOF_LABEL_CLIENT, cn, sn)), serverOk };
}

describe("IpcProofSessions", () => {
  test("happy path proves the connection, and the server proof verifies on the client", () => {
    const s = new IpcProofSessions();
    const c = clientSide(s, "a");
    expect(c.serverOk).toBe(true);
    expect(s.isProven("a")).toBe(false);
    expect(s.proveClient("a", c.clientProof, KEY)).toEqual({ proven: true });
    expect(s.isProven("a")).toBe(true);
  });

  test("a client holding a different key sees a server proof that does not verify", () => {
    const s = new IpcProofSessions();
    expect(clientSide(s, "a", newNonce()).serverOk).toBe(false);
  });

  test("proveClient before prove is refused, and the connection is failed for good", () => {
    const s = new IpcProofSessions();
    refusedWith(() => s.proveClient("a", "ab".repeat(32), KEY), "ERR_PROOF_REFUSED");
    refusedWith(() => s.prove("a", toHex(newNonce()), KEY), "ERR_PROOF_REFUSED");
    expect(s.isProven("a")).toBe(false);
  });

  test("a wrong client proof is refused, and a correct one after it is still refused", () => {
    const s = new IpcProofSessions();
    const c = clientSide(s, "a");
    refusedWith(() => s.proveClient("a", "00".repeat(32), KEY), "ERR_PROOF_REFUSED");
    refusedWith(() => s.proveClient("a", c.clientProof, KEY), "ERR_PROOF_REFUSED");
    expect(s.isProven("a")).toBe(false);
  });

  test("a second prove (challenged or proven) is refused", () => {
    const s = new IpcProofSessions();
    s.prove("a", toHex(newNonce()), KEY);
    refusedWith(() => s.prove("a", toHex(newNonce()), KEY), "ERR_PROOF_REFUSED");

    const t = new IpcProofSessions();
    const c = clientSide(t, "b");
    t.proveClient("b", c.clientProof, KEY);
    refusedWith(() => t.prove("b", toHex(newNonce()), KEY), "ERR_PROOF_REFUSED");
    expect(t.isProven("b")).toBe(false);
  });

  test("malformed nonces and proofs are refused", () => {
    for (const bad of [
      "",
      "ab".repeat(31),
      "AB".repeat(32),
      "zz".repeat(32),
      42,
      null,
      undefined,
    ]) {
      const s = new IpcProofSessions();
      refusedWith(() => s.prove("a", bad, KEY), "ERR_PROOF_REFUSED");
      const t = new IpcProofSessions();
      t.prove("b", toHex(newNonce()), KEY);
      refusedWith(() => t.proveClient("b", bad, KEY), "ERR_PROOF_REFUSED");
    }
  });

  test("no key → unavailable", () => {
    const s = new IpcProofSessions();
    refusedWith(() => s.prove("a", toHex(newNonce()), undefined), "ERR_PROOF_UNAVAILABLE");
    refusedWith(() => s.proveClient("a", "ab".repeat(32), undefined), "ERR_PROOF_UNAVAILABLE");
  });

  test("proof on one connection does not prove another, and forget clears state", () => {
    const s = new IpcProofSessions();
    const c = clientSide(s, "a");
    s.proveClient("a", c.clientProof, KEY);
    expect(s.isProven("b")).toBe(false);
    refusedWith(() => s.proveClient("b", c.clientProof, KEY), "ERR_PROOF_REFUSED");
    s.forget("a");
    expect(s.isProven("a")).toBe(false);
    expect(() => clientSide(s, "a")).not.toThrow();
  });

  test("a replayed client proof from connection A fails on connection B", () => {
    const s = new IpcProofSessions();
    const a = clientSide(s, "a");
    s.proveClient("a", a.clientProof, KEY);
    s.prove("b", toHex(newNonce()), KEY);
    refusedWith(() => s.proveClient("b", a.clientProof, KEY), "ERR_PROOF_REFUSED");
  });
});
