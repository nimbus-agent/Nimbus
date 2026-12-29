/**
 * The CLI's only gateway client (design `2026-12-02-ipc-secret-channel-design.md` §5.2, §5.4).
 *
 * Any method `needsProvenConnection` names is held until THIS connection has proven the gateway with
 * the per-start key file (`session.prove` → verify the server's proof → `session.proveClient`).
 * The secret is written to the socket only after both steps resolved; on a server-proof mismatch
 * the client disconnects and sends nothing further. Every CLI connection is built here
 * (`no-raw-ipc-client.test.ts`), so a command that forgets a helper cannot leak a secret.
 *
 * The key is read fresh from disk for every proof. Proof state is per connection: cleared on
 * `disconnect()` and when the server closes the socket — never in `connect()`, which returns early
 * on a live connection and would otherwise trigger a second `session.prove` the gateway refuses.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Straight from the transport package, not `../../ipc-client/index.ts`: CLI unit tests mock that
// module (and the `proving-ipc-client.ts` facade) process-wide, and a subclass captures its base
// when it is defined.
import {
  type CallOptions,
  IPCClient,
  type IPCClientOptions,
  isJsonRpcError,
} from "@nimbus-dev/client";
import { type CliBasePaths, getCliBasePaths } from "../../paths.ts";
import { noListenerError } from "../gateway-not-running.ts";
import {
  computeProof,
  newNonce,
  PROOF_LABEL_CLIENT,
  PROOF_LABEL_SERVER,
  parseHex32,
  proofKeyFileName,
  proofMatches,
  toHex,
} from "./proof-crypto.ts";
import { needsProvenConnection } from "./secret-ipc-methods.ts";

export type GatewayProofErrorKind =
  | "key-missing"
  | "impostor"
  | "restarted"
  | "refused"
  | "unavailable"
  | "outdated"
  | "no-answer"
  | "connection-lost";

/**
 * How long the two proof calls may take. A gateway answers them at once; a process that holds the
 * socket and never answers must not hold a secret-carrying command for the request budget (which
 * for `connector.auth` is the interactive one, up to an hour).
 */
export const PROOF_TIMEOUT_MS = 10_000;

export class GatewayProofError extends Error {
  constructor(
    readonly kind: GatewayProofErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "GatewayProofError";
  }
}

export function defaultProofKeyPath(
  socketPath: string,
  paths: CliBasePaths = getCliBasePaths(),
): string {
  return join(paths.runtimeDir, proofKeyFileName(socketPath, process.platform));
}

export type ProvingIpcClientOptions = IPCClientOptions & {
  /** The key file to read (default: `defaultProofKeyPath(socketPath)`). */
  readonly keyPath?: string;
  /** Reads the key file (default: `readFileSync(path, "utf8")`). */
  readonly readKeyFile?: (path: string) => string;
  /** The proof calls' timeout (default `PROOF_TIMEOUT_MS`). */
  readonly proofTimeoutMs?: number;
  /**
   * The kind this connection declares (`session.declareKind`) right after every connect: `cli`, the default,
   * or `null` for a caller that declares its own (the MCP adapter declares `mcp`, `mcp/connection.ts`).
   */
  readonly clientKind?: "cli" | null;
};

/** The answer to this connection's own `session.declareKind`, kept so a repeat call is answered locally. */
type KindOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown };

export class ProvingIpcClient extends IPCClient {
  private readonly proofSocketPath: string;
  private readonly keyPathOption: string | undefined;
  private readonly readKeyFile: (path: string) => string;
  private readonly proofTimeoutMs: number;
  /** The transport's own request timeout (0 = none): whichever is shorter ends a silent proof. */
  private readonly transportTimeoutMs: number;
  private proof: Promise<void> | undefined;
  /** The connection `proof` was made on: a proof never counts on any other. */
  private proofGeneration = -1;
  private readonly clientKind: "cli" | null;
  private kindDeclared: Promise<KindOutcome> | undefined;
  /** The connection `kindDeclared` was sent on. */
  private kindGeneration = -1;

  constructor(socketPath: string, opts: ProvingIpcClientOptions = {}) {
    const { keyPath, readKeyFile, proofTimeoutMs, clientKind, ...base } = opts;
    super(socketPath, base);
    this.clientKind = clientKind === undefined ? "cli" : clientKind;
    this.proofSocketPath = socketPath;
    this.keyPathOption = keyPath;
    this.readKeyFile = readKeyFile ?? ((p) => readFileSync(p, "utf8"));
    this.proofTimeoutMs = proofTimeoutMs ?? PROOF_TIMEOUT_MS;
    this.transportTimeoutMs = base.requestTimeoutMs ?? 30_000;
    this.onClose(() => {
      this.proof = undefined;
    });
  }

  /**
   * Connects, then declares this connection's kind as its FIRST frame (ruling P1): the gateway masks customer
   * identifiers for every connection that has not declared an owner kind (I67), so a command that never
   * declared would get stand-ins for the owner's own data. Once per connection; a gateway without
   * `session.declareKind` ("Method not found"), or no answer within `PROOF_TIMEOUT_MS`, leaves it `unknown`
   * and never fails the connect.
   */
  override async connect(): Promise<void> {
    try {
      await super.connect();
    } catch (e) {
      throw noListenerError(e, this.proofSocketPath, getCliBasePaths().demo === true) ?? e;
    }
    if (this.clientKind === null) return;
    if (this.kindDeclared === undefined || this.kindGeneration !== this.transportGeneration) {
      this.kindGeneration = this.transportGeneration;
      this.kindDeclared = this.declareOwnKind(this.clientKind);
    }
    await this.kindDeclared;
  }

  override async call<T>(method: string, params?: unknown, opts?: CallOptions): Promise<T> {
    // A command that still declares `cli` itself (`declareCliClientKind`) gets the gateway's answer to the connect's
    // declaration (a result, or an error such as "Method not found"): the gateway keeps the first declaration, so
    // a second frame would only cost a round trip. When the connect's declaration got no answer (a timeout, a
    // dropped connection), the explicit one is sent, so the connection still gets the chance to become `cli`.
    const own = this.ownDeclaration(method, params);
    if (own !== undefined) {
      const outcome = await own;
      if (outcome.ok) return outcome.value as T;
      if (isJsonRpcError(outcome.error)) throw outcome.error;
    }
    // Disconnected: the transport says so, with no key read and no proof attempted.
    if (needsProvenConnection(method) && this.transportConnected) {
      await this.ensureProven();
      // Defence in depth: the proof must belong to the connection the secret is about to use.
      // (Event-loop ordering makes this unreachable today; the check keeps the guarantee local.)
      if (this.proofGeneration !== this.transportGeneration) throw connectionLost();
    }
    return super.call<T>(method, params, opts);
  }

  override async disconnect(): Promise<void> {
    this.proof = undefined;
    await super.disconnect();
  }

  /** The declaration `connect()` made on this connection, when `method`/`params` repeat it. */
  private ownDeclaration(method: string, params: unknown): Promise<KindOutcome> | undefined {
    if (method !== "session.declareKind" || this.clientKind === null) return undefined;
    if (this.kindGeneration !== this.transportGeneration) return undefined;
    const kind =
      typeof params === "object" && params !== null ? Reflect.get(params, "kind") : undefined;
    return kind === this.clientKind ? this.kindDeclared : undefined;
  }

  private async declareOwnKind(kind: "cli"): Promise<KindOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<KindOutcome>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, error: new Error("session.declareKind got no answer") }),
        this.proofTimeoutMs,
      );
    });
    const sent = super.call<unknown>("session.declareKind", { kind }).then(
      (value): KindOutcome => ({ ok: true, value }),
      (error: unknown): KindOutcome => ({ ok: false, error }),
    );
    try {
      return await Promise.race([sent, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  private ensureProven(): Promise<void> {
    // Tied to the connection, not only to close events: a connection that went away without its
    // close reaching onClose (a framing teardown, then a quick reconnect) must not keep its proof.
    if (this.proof !== undefined && this.proofGeneration !== this.transportGeneration) {
      this.proof = undefined;
    }
    if (this.proof === undefined) {
      this.proofGeneration = this.transportGeneration;
      const attempt: Promise<void> = this.runProof().catch((e: unknown) => {
        // Clear only THIS attempt: a close and reconnect may already have started a newer proof.
        if (this.proof === attempt) this.proof = undefined;
        throw e;
      });
      this.proof = attempt;
    }
    return this.proof;
  }

  private keyPath(): string {
    return this.keyPathOption ?? defaultProofKeyPath(this.proofSocketPath);
  }

  private tryReadKey(path: string): Uint8Array | undefined {
    try {
      return parseHex32(this.readKeyFile(path));
    } catch {
      return undefined;
    }
  }

  /**
   * Ends the connection this proof ran on as a failure: pending calls reject and close handlers
   * run, as when the socket dies (`disconnect()` runs none). A newer connection is never touched.
   */
  private dropProofConnection(generation: number): void {
    if (this.transportGeneration !== generation) return;
    this.proof = undefined;
    this.abortConnection(new Error("IPC connection closed: the gateway proof failed"));
  }

  private async runProof(): Promise<void> {
    const generation = this.transportGeneration;
    const keyPath = this.keyPath();
    const key = this.tryReadKey(keyPath);
    if (key === undefined) {
      throw new GatewayProofError(
        "key-missing",
        `Could not verify the Nimbus gateway: its proof key (${keyPath}) is missing or unreadable, so the secret was not sent. If the gateway was started by an older Nimbus, restart it: nimbus stop && nimbus start. Otherwise the gateway log says why, on a line starting "ipc proof: unavailable".`,
      );
    }
    const clientNonce = newNonce();
    const reply = await this.proofCall(
      "session.prove",
      { clientNonce: toHex(clientNonce) },
      generation,
    );
    const serverNonce = parseHex32(reply?.["serverNonce"]);
    const serverProof = parseHex32(reply?.["serverProof"]);
    if (
      serverNonce === undefined ||
      serverProof === undefined ||
      !proofMatches(computeProof(key, PROOF_LABEL_SERVER, clientNonce, serverNonce), serverProof)
    ) {
      this.dropProofConnection(generation);
      const again = this.tryReadKey(keyPath);
      if (again !== undefined && !proofMatches(again, key)) {
        throw new GatewayProofError(
          "restarted",
          "The Nimbus gateway restarted while connecting. The secret was not sent; run the command again.",
        );
      }
      throw new GatewayProofError(
        "impostor",
        `Something other than your Nimbus gateway is answering on ${this.proofSocketPath}. The secret was not sent.`,
      );
    }
    const clientProof = toHex(computeProof(key, PROOF_LABEL_CLIENT, clientNonce, serverNonce));
    const done = await this.proofCall("session.proveClient", { clientProof }, generation);
    if (done?.["proven"] !== true) throw refused();
  }

  private async proofCall(
    method: string,
    params: unknown,
    generation: number,
  ): Promise<Record<string, unknown> | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.proofTimeoutMs);
    });
    let r: unknown;
    try {
      r = await Promise.race([super.call<unknown>(method, params), timedOut]);
    } catch (e) {
      // The caller's own request timeout fired first: that is still no answer.
      // The caller's own request timeout fired first: that is still no answer. A gateway's
      // JSON-RPC error that merely says so is an answer, not a timeout.
      if (
        !isJsonRpcError(e) &&
        e instanceof Error &&
        e.message.startsWith("IPC request timed out")
      ) {
        r = "timeout";
      } else {
        throw this.proofFailure(e);
      }
    } finally {
      clearTimeout(timer);
    }
    if (r === "timeout") {
      this.dropProofConnection(generation);
      throw new GatewayProofError(
        "no-answer",
        `The process on ${this.proofSocketPath} did not answer the gateway proof within ${describeWait(this.proofWaitMs())}. The secret was not sent.`,
      );
    }
    return typeof r === "object" && r !== null ? (r as Record<string, unknown>) : undefined;
  }

  /** How long a silent proof step actually waited: the shorter of the two timeouts. */
  private proofWaitMs(): number {
    return this.transportTimeoutMs > 0
      ? Math.min(this.proofTimeoutMs, this.transportTimeoutMs)
      : this.proofTimeoutMs;
  }

  /** Names WHY a proof call failed: each cause has a different fix for the person reading it. */
  private proofFailure(e: unknown): GatewayProofError {
    if (!isJsonRpcError(e)) return connectionLost();
    if (e.code === -32601) {
      return new GatewayProofError(
        "outdated",
        "The Nimbus gateway on this socket predates the proof, so the secret was not sent. Restart it: nimbus stop && nimbus start",
      );
    }
    if (e.message === "ERR_PROOF_UNAVAILABLE") {
      return new GatewayProofError(
        "unavailable",
        'The Nimbus gateway could not publish its proof key; its log says why, on a line starting "ipc proof: unavailable". The secret was not sent.',
      );
    }
    return refused();
  }
}

function refused(): GatewayProofError {
  return new GatewayProofError(
    "refused",
    "The Nimbus gateway refused the proof. The secret was not sent.",
  );
}

function connectionLost(): GatewayProofError {
  return new GatewayProofError(
    "connection-lost",
    "The connection to the Nimbus gateway closed during the proof. The secret was not sent.",
  );
}

function describeWait(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
}
