import {
  encodeLine,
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

export class ClientSession {
  readonly clientId: string;
  private readonly reader = new NdjsonLineReader();
  private readonly write: SessionWrite;
  private readonly onRpc: (
    clientId: string,
    msg: JsonRpcRequest | JsonRpcNotification,
  ) => void | Promise<void>;
  private readonly onDispose: (clientId: string) => void;
  /** Told the method of a notification too large for one frame, which is not sent. */
  private readonly onDroppedNotification: (method: string) => void;
  private disposed = false;

  constructor(
    clientId: string,
    write: SessionWrite,
    onRpc: (clientId: string, msg: JsonRpcRequest | JsonRpcNotification) => void | Promise<void>,
    onDispose: (clientId: string) => void,
    onDroppedNotification: (method: string) => void = () => undefined,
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
      this.write(encodeLine(errorResponse(null, -32603, m)));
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
      this.write(encodeLine(errorResponse(null, -32603, m)));
      this.dispose();
    });
  }

  writeOutbound(msg: JsonRpcOutbound): void {
    if (this.disposed) {
      return;
    }
    // Never a frame over the wire limit: the client would have to close the connection (framing.md §7).
    const line = encodeWithinLimit(msg);
    if (line !== undefined) {
      this.write(line);
    } else if ("method" in msg) {
      this.onDroppedNotification(msg.method);
    }
  }

  writeNotification(n: JsonRpcNotification): void {
    this.writeOutbound(n);
  }

  private sendParseFailure(e: unknown): void {
    const msg = e instanceof JsonRpcParseError ? e.message : "Parse error";
    this.write(encodeLine(errorResponse(null, -32700, msg)));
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
