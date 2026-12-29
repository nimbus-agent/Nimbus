/** What the `toolgen.*` methods are given, and their error. */

import type {
  ToolgenConsentBroker,
  ToolgenSaveConsentBroker,
} from "../../toolgen/toolgen-consent-broker.ts";
import type { ToolgenGateDeps } from "../../toolgen/toolgen-gate.ts";
import type { ToolgenInvokeDeps } from "../../toolgen/toolgen-invoke-gate.ts";
import type { ToolgenSaveDeps } from "../../toolgen/toolgen-save-gate.ts";

import { requireNonEmptyStringParam } from "../rpc-params.ts";
import type { ClientKind } from "../server/client-kind.ts";

/** A `ToolgenRpcError` carries the JSON-RPC error code surfaced by the dispatcher chain. */
export class ToolgenRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "ToolgenRpcError";
  }
}

export interface ToolgenRpcCtx {
  /** Everything `createGeneratedTool` needs; assembled once at boot. Carries the registry. */
  readonly gateDeps: ToolgenGateDeps;
  /** The owner-approval broker this surface answers into. */
  readonly consent: ToolgenConsentBroker;
  /**
   * Everything `saveGeneratedTool` needs; assembled once at boot. Carries the SAME `registry` and
   * `db` instances `gateDeps` does -- a saved tool a session just created must be visible to a
   * `toolgen.save` call in the same process without a second lookup path.
   */
  readonly saveDeps: ToolgenSaveDeps;
  /**
   * The owner-approval broker `toolgen.save` answers into -- a SEPARATE instance from `consent`
   * above, deliberately. `ToolgenSaveConsentBroker` sends under its own method name
   * (`toolgen.saveApprovalRequest`, never `toolgen.approvalRequest`), so a save prompt cannot be
   * rendered with the create prompt's copy (`toolgen-consent-broker.ts`'s docstring). Wiring THIS
   * field to the same instance as `consent` would make that distinction exist only in the type
   * system: every existing test for `toolgen.approvalRespond` would keep passing while a save
   * approval silently answered on the wrong broker.
   */
  readonly saveConsent: ToolgenSaveConsentBroker;
  /**
   * Task 11's `removeToolScript`, bound to the config dir — the EPHEMERAL script store
   * (`toolgen/ephemeral/<toolId>`) only, never `saved/`. A revoked tool that leaves its script
   * behind is a tool the next session could still be pointed at. The CLI cannot do this itself: it
   * never touches the gateway's config dir directly, only IPC, so the drop has to happen on this
   * side of the wire.
   */
  readonly removeScript: (toolId: string) => Promise<void>;
  /**
   * `removeSavedTool` (`toolgen-saved-store.ts`), bound to the config dir: the `saved/<toolId>`
   * directory — script, artifact and signature together. Injected rather than imported for the
   * same reason `removeScript` is: this module holds no config dir of its own, and a test drives
   * the revoke sequence without a real filesystem.
   *
   * Idempotent by contract (`rm(..., { force: true })`), so revoking an ephemeral-only tool that
   * never had a saved directory is a no-op rather than a failure.
   */
  readonly removeSavedDir: (toolId: string) => Promise<void>;
  /**
   * Backed by `deleteCredentialsForTool` (`toolgen-credentials.ts`), which deletes every
   * `toolgen.<toolId>.*` Vault key by PREFIX -- no host list, so it also catches a credential for a
   * host no longer in the tool's current envelope, while excluding the signing keypair's own
   * `toolgen.signing.` prefix. Until this existed, a revoked tool's per-host Vault bindings
   * outlived both the tool and the gateway, keyed to a toolId nothing would ever call again.
   */
  readonly revokeCredentialsForTool: (toolId: string) => Promise<void>;
  /**
   * Everything `invokeSavedTool` (`toolgen-invoke-gate.ts`, Tasks 1-3) needs to run
   * `toolgen.invoke`. Shares the SAME `registry` instance as `gateDeps`/`saveDeps` above, for the
   * same reason those two share it with each other: a tool saved this session must be invocable
   * without a second lookup path.
   */
  readonly invokeDeps: ToolgenInvokeDeps;
}

/** What a handler sees: the assembled context and the calling connection's declared kind. */
export type ToolgenCallCtx = ToolgenRpcCtx & { readonly callerKind: ClientKind };

/** `ERR_INVALID_PARAMS: <key> (non-empty string) required`, as a `ToolgenRpcError`. */
export function requireString(params: unknown, key: string): string {
  return requireNonEmptyStringParam(params, key, ToolgenRpcError);
}
