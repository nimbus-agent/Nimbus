import { IPC_MAX_LINE_BYTES, NdjsonLineReader as SdkNdjsonLineReader } from "@nimbus-dev/sdk/ipc";

export { IPC_MAX_LINE_BYTES };

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
  id: JsonRpcId;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: JsonRpcErrorBody;
}

export type JsonRpcOutbound = JsonRpcSuccess | JsonRpcErrorResponse | JsonRpcNotification;

export function encodeLine(message: JsonRpcOutbound): string {
  return `${JSON.stringify(message)}\n`;
}

/**
 * The largest string id accepted, in bytes as encoded (quotes and escapes included). The error that
 * replaces an oversized reply echoes the id, so an unbounded id could push that error over the frame
 * limit too; refused before dispatch, an over-long id never gets that far.
 */
export const MAX_ID_BYTES = 1024;

/** The `data.code` of the error that replaces a reply too large for one frame. */
export const REPLY_TOO_LARGE = "ERR_REPLY_TOO_LARGE";

/**
 * Encodes `message` as one frame no larger than the wire limit (framing.md §6: 1048576 UTF-8 octets,
 * the LF not counted). A reader that sees a bigger frame must close the stream for good (§7), so a
 * reply over the limit is replaced by a small error for the same id, and a notification over it is
 * not sent at all (`undefined`): it has no id to answer.
 */
export function encodeWithinLimit(
  message: JsonRpcOutbound,
  limit: number = IPC_MAX_LINE_BYTES,
): string | undefined {
  const text = JSON.stringify(message);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= limit) return `${text}\n`;
  if (!("id" in message)) return undefined;
  return encodeLine(
    errorResponse(
      message.id,
      -32603,
      `${REPLY_TOO_LARGE}: the reply is ${String(bytes)} bytes, over the ${String(limit)}-byte frame limit; ask for less`,
      { code: REPLY_TOO_LARGE, bytes, limit },
    ),
  );
}

export class JsonRpcParseError extends Error {
  override readonly name = "JsonRpcParseError";
}

export class NdjsonLineReader {
  private readonly inner: SdkNdjsonLineReader;

  constructor() {
    this.inner = new SdkNdjsonLineReader({ lineLimitError: JsonRpcParseError });
  }

  push(chunk: Uint8Array): string[] {
    return this.inner.push(chunk);
  }

  flush(): string[] {
    return this.inner.flush();
  }
}

export function parseJsonRpcLine(line: string): JsonRpcRequest | JsonRpcNotification {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new JsonRpcParseError("Invalid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new JsonRpcParseError("JSON-RPC payload must be an object");
  }
  const o = parsed as Record<string, unknown>;
  if (o["jsonrpc"] !== "2.0") {
    throw new JsonRpcParseError('Invalid or missing jsonrpc "2.0" field');
  }
  if (typeof o["method"] !== "string" || o["method"].length === 0) {
    throw new JsonRpcParseError("Invalid or missing method");
  }
  const hasId = Object.hasOwn(o, "id");
  if (hasId) {
    const id = o["id"];
    if (id !== null && typeof id !== "string" && typeof id !== "number") {
      throw new JsonRpcParseError("Invalid id");
    }
    if (typeof id === "string" && Buffer.byteLength(JSON.stringify(id), "utf8") > MAX_ID_BYTES) {
      throw new JsonRpcParseError(`Invalid id: over ${String(MAX_ID_BYTES)} bytes`);
    }
    return {
      jsonrpc: "2.0",
      method: o["method"],
      ...(Object.hasOwn(o, "params") ? { params: o["params"] } : {}),
      id,
    };
  }
  return {
    jsonrpc: "2.0",
    method: o["method"],
    ...(Object.hasOwn(o, "params") ? { params: o["params"] } : {}),
  };
}

export function isRequest(msg: JsonRpcRequest | JsonRpcNotification): msg is JsonRpcRequest {
  return Object.hasOwn(msg, "id");
}

export function errorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}
