/** The checks of what a caller sends to `toolgen.*`: tool ids, credential bindings and strings. */

import { asRecord } from "../../connectors/unknown-record.ts";
import { assertSafeToolId } from "../../toolgen/toolgen-script-store.ts";
import {
  ERR_TOOLGEN_TOOL_ID_INVALID,
  ERR_TOOLGEN_TOOL_ID_RESERVED,
  type ToolCredentialBinding,
  type ToolCredentialParam,
  ToolgenError,
} from "../../toolgen/toolgen-types.ts";
import { requireNonEmptyStringParam } from "../rpc-params.ts";
import { ToolgenRpcError } from "./context.ts";

/**
 * The one tool id this surface will never act on. `signing` is a perfectly well-formed tool id by
 * `assertSafeToolId`'s regex, and its per-tool Vault prefix `toolgen.signing.` is byte-for-byte the
 * prefix the artifact-signing keypair lives under (`TOOLGEN_SIGNING_KEY_PREFIX`) — so a
 * `toolgen.revoke` for it used to delete `toolgen.signing.privkey` and `toolgen.signing.pubkey`,
 * making every saved tool on the machine permanently `pubkey_unavailable`.
 *
 * `deleteCredentialsForTool` now skips that prefix itself, which is the fix that actually protects
 * the keyspace. This constant is the SECOND check, at the boundary where the caller's string
 * arrives: a caller-supplied value that can name the Vault's own keyspace should fail twice, and
 * the boundary is also the only place that can answer with a NAMED refusal rather than silently
 * doing nothing.
 */
const RESERVED_TOOL_ID = "signing";

/**
 * Validate a caller-supplied `toolId` before any of it reaches a filesystem path or a Vault key
 * prefix. Two refusals, distinguished by code (see `toolgen-types.ts`):
 *
 * - shape — `assertSafeToolId` throws a plain `Error` (it is a programmer-facing assertion at the
 *   MINT site, where an unsafe id is a bug rather than input). Over IPC the same condition is
 *   ordinary bad input, so it is re-thrown as a coded `ToolgenError` a caller can branch on.
 * - reserved — the shape check passes and the id must still be refused; see `RESERVED_TOOL_ID`.
 *
 * Applied to the two methods that let a caller's string address the Vault keyspace or the saved
 * store: `toolgen.revoke` (deletes by prefix / by path) and `toolgen.credentialSet` (writes a key
 * composed from it). `toolgen.save` needs no such guard — it resolves the id against the LIVE
 * registry first and refuses an unknown one, so an arbitrary string never reaches anything.
 */
export function assertCallerToolId(toolId: string): void {
  try {
    assertSafeToolId(toolId);
  } catch {
    throw new ToolgenError(ERR_TOOLGEN_TOOL_ID_INVALID, "toolId must match ^[A-Za-z0-9_-]{1,64}$");
  }
  if (toolId === RESERVED_TOOL_ID) {
    throw new ToolgenError(
      ERR_TOOLGEN_TOOL_ID_RESERVED,
      `toolId "${RESERVED_TOOL_ID}" is reserved and is never minted as a tool`,
    );
  }
}

/** `ERR_INVALID_PARAMS: <key> (non-empty string) required`, as a `ToolgenRpcError`. */
export function requireString(params: unknown, key: string): string {
  return requireNonEmptyStringParam(params, key, ToolgenRpcError);
}

/**
 * `<host>=<token>` from `nimbus tool create` means a BEARER binding (spec § 9.2). `header` and
 * `basic` bindings are reachable from no user-facing path in this slice — a stated bound, not an
 * oversight: the broker applies them correctly and nothing yet writes one.
 *
 * A malformed entry is DROPPED rather than throwing: a partially-typed credential must not abort a
 * create the owner is about to be asked to approve, and the approval prompt shows the hosts that
 * actually got one, so a dropped entry is visible there.
 */
export function parseCredentials(raw: unknown): ToolCredentialParam[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolCredentialParam[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    if (rec === undefined) continue;
    const host = rec["host"];
    const token = rec["token"];
    if (typeof host !== "string" || host === "") continue;
    if (typeof token !== "string" || token === "") continue;
    out.push({ host, binding: { type: "bearer", token } });
  }
  return out;
}

/**
 * Narrow `params.binding` into a `ToolCredentialBinding`, matching the CLI's `CredentialSchemeArg`
 * shape field-for-field. Every failure message names only FIELD NAMES, never a value -- a
 * malformed binding must not echo the secret the owner is trying to set back into an error.
 */
export function parseCredentialBinding(raw: unknown): ToolCredentialBinding {
  const rec = asRecord(raw);
  if (rec === undefined) {
    throw new ToolgenRpcError(-32602, "ERR_INVALID_PARAMS: binding (object) required");
  }
  const type = rec["type"];
  if (type === "bearer") {
    const token = rec["token"];
    if (typeof token !== "string" || token === "") {
      throw new ToolgenRpcError(
        -32602,
        "ERR_INVALID_PARAMS: binding.token (non-empty string) required",
      );
    }
    return { type: "bearer", token };
  }
  if (type === "header") {
    const headerName = rec["headerName"];
    const value = rec["value"];
    if (
      typeof headerName !== "string" ||
      headerName === "" ||
      typeof value !== "string" ||
      value === ""
    ) {
      throw new ToolgenRpcError(
        -32602,
        "ERR_INVALID_PARAMS: binding.headerName and binding.value (non-empty strings) required",
      );
    }
    return { type: "header", headerName, value };
  }
  if (type === "basic") {
    const username = rec["username"];
    const password = rec["password"];
    if (
      typeof username !== "string" ||
      username === "" ||
      typeof password !== "string" ||
      password === ""
    ) {
      throw new ToolgenRpcError(
        -32602,
        "ERR_INVALID_PARAMS: binding.username and binding.password (non-empty strings) required",
      );
    }
    return { type: "basic", username, password };
  }
  throw new ToolgenRpcError(
    -32602,
    'ERR_INVALID_PARAMS: binding.type must be "bearer", "header", or "basic"',
  );
}
