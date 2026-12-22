import {
  encodeWithinLimit,
  errorResponse,
  type JsonRpcNotification,
  type JsonRpcOutbound,
  JsonRpcParseError,
  type JsonRpcRequest,
  NdjsonLineReader,
  parseJsonRpcLine,
} from "./jsonrpc.ts";

export type SessionWrite = (line: string) => void;

/** Rewrites a message on its way out (I67: the customer-data mask for a connection that is not the owner's). */
export type OutboundTransform = (msg: JsonRpcOutbound) => JsonRpcOutbound;

/** Why a notification was not sent. */
export type DroppedNotificationReason = "frame-limit" | "transform-failed";

/**
 * Sent in place of a reply whose transform threw: the untransformed reply is never sent, and the caller is not
 * left waiting on its id.
 */
export const OUTBOUND_TRANSFORM_FAILED_MESSAGE =
  "The gateway could not prepare this reply for this connection, so it was not sent";

export class ClientSession {
  readonly clientId: string;
  private readonly reader = new NdjsonLineReader();
  private readonly write: SessionWrite;
  private readonly onRpc: (
    clientId: string,
    msg: JsonRpcRequest | JsonRpcNotification,
  ) => void | Promise<void>;
  private readonly onDispose: (clientId: string) => void;
  /** Told the method of a notification that is not sent: too large for one frame, or its transform threw. */
  private readonly onDroppedNotification: (
    method: string,
    reason: DroppedNotificationReason,
  ) => void;
  /** Applied to every outbound message in `writeOutbound`, the one way out of a session. */
  private transform: OutboundTransform = (msg) => msg;
  private disposed = false;

  constructor(
    clientId: string,
    write: SessionWrite,
    onRpc: (clientId: string, msg: JsonRpcRequest | JsonRpcNotification) => void | Promise<void>,
    onDispose: (clientId: string) => void,
    onDroppedNotification: (method: string, reason: DroppedNotificationReason) => void = () =>
      undefined,
  ) {
    this.clientId = clientId;
    this.write = write;
    this.onRpc = onRpc;
    this.onDispose = onDispose;
    this.onDroppedNotification = onDroppedNotification;
  }

  push(chunk: Uint8Array): void {
    if (this.disposed) {
      return;
    }
    let lines: string[];
    try {
      lines = this.reader.push(chunk);
    } catch (e) {
      this.sendParseFailure(e);
      return;
    }
    void this.dispatchLines(lines).catch((e: unknown) => {
      const m = e instanceof Error ? e.message : "dispatch error";
      this.writeOutbound(errorResponse(null, -32603, m));
      this.dispose();
    });
  }

  endInput(): void {
    if (this.disposed) {
      return;
    }
    let lines: string[];
    try {
      lines = this.reader.flush();
    } catch (e) {
      this.sendParseFailure(e);
      return;
    }
    void this.dispatchLines(lines).catch((e: unknown) => {
      const m = e instanceof Error ? e.message : "dispatch error";
      this.writeOutbound(errorResponse(null, -32603, m));
      this.dispose();
    });
  }

  /**
   * Sets the transform every later outbound message passes through (responses, errors, notifications and the
   * session's own error replies). The server sets it once, right after it creates the session (I67).
   */
  setOutboundTransform(fn: OutboundTransform): void {
    this.transform = fn;
  }

  writeOutbound(msg: JsonRpcOutbound): void {
    if (this.disposed) {
      return;
    }
    const out = this.transformed(msg);
    if (out === undefined) {
      if ("method" in msg) this.onDroppedNotification(msg.method, "transform-failed");
      return;
    }
    // Never a frame over the wire limit: the client would have to close the connection (framing.md §7).
    const line = encodeWithinLimit(out);
    if (line !== undefined) {
      this.write(line);
    } else if ("method" in out) {
      this.onDroppedNotification(out.method, "frame-limit");
    }
  }

  /**
   * The message as the transform rewrites it. Fails closed: a transform that throws never lets the original
   * through; a reply becomes a fixed error on its id, and a notification is dropped (`undefined`).
   */
  private transformed(msg: JsonRpcOutbound): JsonRpcOutbound | undefined {
    try {
      return this.transform(msg);
    } catch {
      return "id" in msg
        ? errorResponse(msg.id, -32603, OUTBOUND_TRANSFORM_FAILED_MESSAGE)
        : undefined;
    }
  }

  writeNotification(n: JsonRpcNotification): void {
    this.writeOutbound(n);
  }

  private sendParseFailure(e: unknown): void {
    const msg = e instanceof JsonRpcParseError ? e.message : "Parse error";
    this.writeOutbound(errorResponse(null, -32700, msg));
    this.dispose();
  }

  private async dispatchLines(lines: string[]): Promise<void> {
    for (const line of lines) {
      let msg: JsonRpcRequest | JsonRpcNotification;
      try {
        msg = parseJsonRpcLine(line);
      } catch (e) {
        if (e instanceof JsonRpcParseError) {
          this.writeOutbound(errorResponse(e.id, e.rpcCode, e.message));
        } else {
          this.writeOutbound(errorResponse(null, -32700, "Parse error"));
        }
        continue;
      }
      try {
        await this.onRpc(this.clientId, msg); // NOSONAR S9382: sequential by design - a client's pipelined messages are handled in arrival order, so each sees the effects (vault/DB writes) of the ones before it
      } catch (e) {
        try {
          const m = e instanceof Error ? e.message : "Internal error";
          this.writeOutbound(errorResponse(null, -32603, m));
        } catch {
          this.dispose();
        }
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.onDispose(this.clientId);
  }
}
