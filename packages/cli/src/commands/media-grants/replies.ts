/** The gateway's `media.*` replies, checked before anything is printed from them. */

import type { IPCClient } from "../../ipc-client/index.ts";
import { asRecord } from "../../lib/json-object.ts";
import type { GrantListEntry } from "./render.ts";

function toGrantListEntry(raw: unknown): GrantListEntry | undefined {
  const r = asRecord(raw);
  const itemId = typeof r["itemId"] === "string" ? r["itemId"] : undefined;
  const modelVendor = typeof r["modelVendor"] === "string" ? r["modelVendor"] : undefined;
  const grantedAt = typeof r["grantedAt"] === "number" ? r["grantedAt"] : undefined;
  if (itemId === undefined || modelVendor === undefined || grantedAt === undefined) {
    return undefined;
  }
  const title = typeof r["title"] === "string" ? r["title"] : null;
  return { itemId, title, modelVendor, grantedAt };
}

/** `media.grants.list()` -> `{ grants: MediaGrantWithTitle[] }` (`ipc/media-rpc.ts`). */
export async function fetchGrantList(c: IPCClient): Promise<GrantListEntry[]> {
  const res = await c.call<unknown>("media.grants.list", {});
  const rawGrants = asRecord(res)["grants"];
  if (!Array.isArray(rawGrants)) return [];
  const out: GrantListEntry[] = [];
  for (const raw of rawGrants) {
    const entry = toGrantListEntry(raw);
    if (entry !== undefined) out.push(entry);
  }
  return out;
}

interface AllowRemoteResult {
  readonly granted: number;
  readonly alreadyGranted: number;
}

/** `media.allowRemote(...)` -> `{ granted, alreadyGranted }` (`ipc/media-rpc.ts`). */
export function toAllowRemoteResult(raw: unknown): AllowRemoteResult {
  const r = asRecord(raw);
  const granted = typeof r["granted"] === "number" ? r["granted"] : undefined;
  const alreadyGranted = typeof r["alreadyGranted"] === "number" ? r["alreadyGranted"] : undefined;
  if (granted === undefined || alreadyGranted === undefined) {
    throw new Error(
      "nimbus media allow-remote: malformed media.allowRemote response from the gateway",
    );
  }
  return { granted, alreadyGranted };
}

interface RevokeResult {
  readonly revoked: number;
}

/** `media.grants.revoke(...)` -> `{ revoked }` (`ipc/media-rpc.ts`). */
export function toRevokeResult(raw: unknown): RevokeResult {
  const r = asRecord(raw);
  const revoked = typeof r["revoked"] === "number" ? r["revoked"] : undefined;
  if (revoked === undefined) {
    throw new Error(
      "nimbus media grants revoke: malformed media.grants.revoke response from the gateway",
    );
  }
  return { revoked };
}

export async function fetchAlreadyGrantedItemIds(
  c: IPCClient,
  vendor: string,
): Promise<Set<string>> {
  const grants = await fetchGrantList(c);
  return new Set(grants.filter((g) => g.modelVendor === vendor).map((g) => g.itemId));
}
