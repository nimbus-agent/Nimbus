/** What the `share.*` handlers are given, and their error. */

import type { Database } from "bun:sqlite";
import type { LazyMeshToolMap } from "../../connectors/lazy-mesh/tool-map.ts";
import type { ShareFile } from "../../share/share-format.ts";
import type { ConsentOrigin } from "../../util/consent-broker.ts";
import type { SafeFetchDeps } from "../../util/safe-fetch.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { requireNonEmptyStringParam } from "../rpc-params.ts";
import type { ClientKind } from "../server/client-kind.ts";

/** A `ShareRpcError` carries the JSON-RPC error code surfaced by the dispatcher chain. */
export class ShareRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "ShareRpcError";
    this.rpcCode = rpcCode;
  }
}

/** `ERR_INVALID_PARAMS: <key> (non-empty string) required`, as a `ShareRpcError`. */
export function requireString(params: unknown, key: string): string {
  return requireNonEmptyStringParam(params, key, ShareRpcError);
}

/**
 * Config-pinned HTTP sink (the only host the `--http` share sink may target). `url === ""` means the
 * http sink is not configured → `share.create` with an http sink fails closed. The bearer token is
 * Vault-only (Non-Negotiable #3): config holds only the Vault key NAME (`authVaultKey`).
 */
export interface ShareHttpSinkConfig {
  readonly url: string;
  readonly authHeaderName?: string;
  readonly authVaultKey?: string;
}

/** Pre-resolved session content handed to `createShare`'s sync `collectSession`. */
export interface ShareSessionContent {
  readonly turns: readonly { role: "user" | "assistant"; text: string; timestamp: number }[];
  readonly toolCalls: readonly {
    toolId: string;
    service: string;
    params: unknown;
    status: string;
  }[];
}

export interface ShareRpcCtx {
  readonly db: Database;
  readonly vault: NimbusVault;
  /** Origin display label embedded in the signed share body (e.g. the hostname). */
  readonly label: string;
  readonly now: () => number;
  /**
   * Pre-resolves the session content (async). `share.create` awaits this, then hands `createShare` a
   * sync closure over the result — keeping `createShare`'s sync `collectSession` contract intact.
   */
  readonly collectSession: (sessionId: string) => Promise<ShareSessionContent>;
  /**
   * The OWNER-HITL approval round-trip. In production this MUST route to the fail-closed
   * `shareConsent` broker (wired in `platform/assemble.ts`, D21-extension): a denied/timed-out
   * approval persists + signs NOTHING. Never an always-true stub.
   */
  readonly requestApproval: (
    sessionId: string,
    kind: string,
    sink: string,
    preview: unknown,
    redactionSet: readonly string[],
    /** Where the share goes (shown to the owner), and the connection whose call raised it. */
    extra: { readonly destination: string | null; readonly origin: ConsentOrigin },
  ) => Promise<boolean>;
  readonly recordAudit: (e: {
    actionType: string;
    hitlStatus: string;
    actionJson: string;
    timestamp: number;
    sessionId?: string;
  }) => void;
  /**
   * Owner-side answer to a pending approval → `shareConsent.respondIf`. True only if the request
   * exists and `mayAnswer` accepts the connection that raised it; otherwise it stays pending.
   */
  readonly respondApproval: (
    requestId: string,
    approved: boolean,
    mayAnswer: (origin: ConsentOrigin | undefined) => boolean,
  ) => boolean;
  readonly httpSink: ShareHttpSinkConfig;
  /** The resolver and `fetch` a share is sent and read with. Tests supply them; production leaves it out. */
  readonly httpDeps?: SafeFetchDeps;
  /**
   * The live connector tool map for recipe replay (Slice 8c). Mesh-backed in production
   * (`platform/assemble.ts`). A tool absent from the map → `missing-connector`. Read-only by
   * construction: the runner only ever invokes tools the positive allowlist classifies read-only.
   */
  readonly listReplayTools: () => Promise<LazyMeshToolMap>;
  /**
   * Deliver an already-approved, already-signed share to a federation peer (origin emit, Slice 8d).
   * Returns `true` if delivered, `false` if the peer is unknown/unreachable — the persisted+signed
   * share remains as a local artifact either way. Optional: wired in Task 12; absent in tests.
   */
  readonly deliverToPeer?: (share: ShareFile, peerId: string) => Promise<boolean>;
}

/** The connection calling a share method: its id and the kind it declared. */
export interface ShareCaller {
  readonly clientId: string;
  readonly kind: ClientKind;
}

/** What a share handler sees: the assembled context plus the calling connection. */
export type ShareCallCtx = ShareRpcCtx & { readonly caller: ShareCaller };
