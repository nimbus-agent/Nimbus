/** Turning what the shell hands back into a typed value or a typed error. */

import { redactSensitiveSubstrings } from "../redact";
import {
  GatewayOfflineError,
  JsonRpcError,
  type JsonRpcErrorPayload,
  MethodNotAllowedError,
} from "../types";

export function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function assertShape<T>(
  v: unknown,
  name: string,
  check: (r: Record<string, unknown>) => boolean,
): T {
  if (!isRecord(v) || !check(v)) {
    throw new Error(`IPC response for ${name} has unexpected shape`);
  }
  return v as unknown as T;
}

export function parseError(err: unknown): Error {
  let msg: string;
  if (typeof err === "string") {
    msg = err;
  } else if (err instanceof Error) {
    msg = err.message;
  } else {
    msg = JSON.stringify(err);
  }
  msg = redactSensitiveSubstrings(msg);
  if (msg.startsWith("ERR_METHOD_NOT_ALLOWED")) {
    const method = msg.split(":")[1] ?? "unknown";
    return new MethodNotAllowedError(method);
  }
  if (msg.startsWith("ERR_GATEWAY_OFFLINE")) return new GatewayOfflineError();
  try {
    const parsed = JSON.parse(msg) as JsonRpcErrorPayload;
    if (typeof parsed.code === "number" && typeof parsed.message === "string") {
      return new JsonRpcError(parsed);
    }
  } catch {
    /* not a JSON-RPC error payload */
  }
  return new Error(msg);
}
