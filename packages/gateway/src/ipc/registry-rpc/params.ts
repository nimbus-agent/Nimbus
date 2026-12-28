/** The parameter checks and wiring checks every `registry.*` method starts with. */

import { RpcMethodError } from "../server/rpc-error.ts";
import type { RegistryFetchBag } from "./types.ts";

export const FINGERPRINT_RE = /^[0-9a-f]{32}$/;

export function invalidParams(detail: string): RpcMethodError {
  return new RpcMethodError(-32602, `ERR_INVALID_PARAMS: ${detail}`);
}

/** An optional boolean param: absent is `false`; anything but a boolean is invalid. */
export function optionalBooleanParam(
  rec: Record<string, unknown> | undefined,
  key: string,
): boolean {
  const v = rec?.[key];
  if (v === undefined) return false;
  if (typeof v !== "boolean") throw invalidParams(`${key} must be a boolean`);
  return v;
}

export function stringParam(rec: Record<string, unknown> | undefined, key: string): string {
  const v = rec?.[key];
  if (typeof v !== "string" || v.trim() === "") {
    throw invalidParams(`${key} (non-empty string) required`);
  }
  return v.trim();
}

export function requireFetch(fetch: RegistryFetchBag | undefined): RegistryFetchBag {
  if (fetch === undefined) {
    throw new RpcMethodError(-32603, "Registry fetch is not configured on this gateway");
  }
  return fetch;
}
