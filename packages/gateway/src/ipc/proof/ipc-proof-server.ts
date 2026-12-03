/**
 * The IPC server's side of the proven local channel: stages the key before the listener binds,
 * moves it into place only once the bind succeeded (so a second gateway that loses the bind never
 * replaces or deletes the live gateway's key), retires it after the listener closes, and answers
 * `session.prove` / `session.proveClient`. Kept out of `server/server.ts` so that file only calls
 * a few methods.
 */

import { type ProofKeyStatus, retireProofKey, stageProofKey } from "./ipc-proof-key-file.ts";
import { IpcProofSessions } from "./ipc-proof-sessions.ts";

export type ProofKeyPublisher = {
  /** Writes and checks the key under a temp name; the final name is untouched. */
  stage(): void;
  /** After a successful bind: moves the staged key into place. */
  commit(): ProofKeyStatus;
  /** The bind failed: deletes the staged key only. */
  abort(): void;
  /** On stop: deletes the committed key (never one this server did not commit). */
  retire(): void;
};

export interface IpcProofServer {
  /** Before the listener binds. */
  stage(): void;
  /** After the listener bound. */
  commit(): void;
  /** The bind failed. */
  abort(): void;
  stop(): void;
  /** Answers a proof method; `undefined` when `method` is not one. */
  tryHandle(
    clientId: string,
    method: string,
    params: unknown,
  ): { readonly value: unknown } | undefined;
  forget(clientId: string): void;
  isProven(clientId: string): boolean;
}

export function defaultProofKeyPublisher(
  dataDir: string | undefined,
  socketPath: string,
  log: (msg: string) => void,
): ProofKeyPublisher {
  let staged: ReturnType<typeof stageProofKey> | undefined;
  let path: string | undefined;
  return {
    stage() {
      staged =
        dataDir === undefined
          ? { status: "unavailable", reason: "no data directory" }
          : stageProofKey({ dataDir, socketPath, platform: process.platform, log });
    },
    commit() {
      const s: ProofKeyStatus =
        staged === undefined
          ? { status: "unavailable", reason: "not staged" }
          : staged.status === "staged"
            ? staged.commit()
            : staged;
      staged = undefined;
      path = s.status === "ready" ? s.path : undefined;
      // This gateway owns the socket now: a stale key from an earlier run must not outlive it,
      // or clients would prove against a key this gateway does not hold.
      if (s.status === "unavailable" && s.path !== undefined) retireProofKey(s.path);
      return s;
    },
    abort() {
      if (staged?.status === "staged") staged.abort();
      staged = undefined;
    },
    retire() {
      if (path !== undefined) retireProofKey(path);
      path = undefined;
    },
  };
}

/** The default status line: a pino-shaped JSON line on stderr, which the gateway log captures. */
export function stderrProofLog(msg: string): void {
  process.stderr.write(
    `${JSON.stringify({ level: 30, time: Date.now(), pid: process.pid, name: "ipc-proof", msg })}\n`,
  );
}

function paramOf(params: unknown, name: string): unknown {
  return typeof params === "object" && params !== null
    ? (params as Record<string, unknown>)[name]
    : undefined;
}

export function createIpcProofServer(
  publisher: ProofKeyPublisher,
  log: (msg: string) => void,
): IpcProofServer {
  const sessions = new IpcProofSessions();
  let key: Uint8Array | undefined;
  return {
    stage: () => publisher.stage(),
    commit() {
      const s = publisher.commit();
      key = s.status === "ready" ? s.key : undefined;
      log(s.status === "ready" ? "ipc proof: ready" : `ipc proof: unavailable (${s.reason})`);
    },
    abort: () => publisher.abort(),
    stop() {
      key = undefined;
      publisher.retire();
    },
    tryHandle(clientId, method, params) {
      if (method === "session.prove") {
        return { value: sessions.prove(clientId, paramOf(params, "clientNonce"), key) };
      }
      if (method === "session.proveClient") {
        return { value: sessions.proveClient(clientId, paramOf(params, "clientProof"), key) };
      }
      return undefined;
    },
    forget: (clientId) => sessions.forget(clientId),
    isProven: (clientId) => sessions.isProven(clientId),
  };
}
