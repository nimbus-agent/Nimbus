/**
 * Per-connection proof state (design `2026-12-02-ipc-secret-channel-design.md` §5.2).
 *
 * `none → challenged → proven`, or `→ failed`. One attempt per challenge; any out-of-order or
 * malformed call moves the connection to `failed`, which is final (the client opens a new
 * connection to try again). Every transition reads and writes the map synchronously, so two
 * requests in flight on one connection cannot interleave a transition.
 *
 * Keyed by the gateway's own connection id, like `ClientKindStore`; `forget` runs on disconnect.
 * Errors never echo params: the two fixed messages are all a caller learns.
 */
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

type ProofState =
  | {
      readonly kind: "challenged";
      readonly clientNonce: Uint8Array;
      readonly serverNonce: Uint8Array;
    }
  | { readonly kind: "proven" }
  | { readonly kind: "failed" };

const unavailable = (): RpcMethodError => new RpcMethodError(-32000, "ERR_PROOF_UNAVAILABLE");

export class IpcProofSessions {
  private readonly states = new Map<string, ProofState>();

  prove(
    clientId: string,
    clientNonceHex: unknown,
    key: Uint8Array | undefined,
  ): { serverNonce: string; serverProof: string } {
    if (key === undefined) throw unavailable();
    const clientNonce = parseHex32(clientNonceHex);
    if (this.states.has(clientId) || clientNonce === undefined) throw this.fail(clientId);
    const serverNonce = newNonce();
    this.states.set(clientId, { kind: "challenged", clientNonce, serverNonce });
    return {
      serverNonce: toHex(serverNonce),
      serverProof: toHex(computeProof(key, PROOF_LABEL_SERVER, clientNonce, serverNonce)),
    };
  }

  proveClient(
    clientId: string,
    clientProofHex: unknown,
    key: Uint8Array | undefined,
  ): { proven: true } {
    if (key === undefined) throw unavailable();
    const state = this.states.get(clientId);
    const received = parseHex32(clientProofHex);
    if (state?.kind !== "challenged" || received === undefined) throw this.fail(clientId);
    const expected = computeProof(key, PROOF_LABEL_CLIENT, state.clientNonce, state.serverNonce);
    if (!proofMatches(expected, received)) throw this.fail(clientId);
    this.states.set(clientId, { kind: "proven" });
    return { proven: true };
  }

  isProven(clientId: string): boolean {
    return this.states.get(clientId)?.kind === "proven";
  }

  forget(clientId: string): void {
    this.states.delete(clientId);
  }

  private fail(clientId: string): RpcMethodError {
    this.states.set(clientId, { kind: "failed" });
    return new RpcMethodError(-32000, "ERR_PROOF_REFUSED");
  }
}
