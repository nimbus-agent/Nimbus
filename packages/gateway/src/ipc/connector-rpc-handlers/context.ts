// Type-only module: NO executable runtime logic. It is exact-path-excluded from the coverage floor
// in scripts/coverage-floor/exclusions.ts (a type-only file emits no SF: lcov record). Adding runtime
// logic here would silently bypass the floor — put runtime logic in a separate, covered module.

import type { PKCEOptions, PKCEResult } from "../../auth/pkce.ts";
import type { AdoFetch } from "../../connectors/azure-devops-sync.ts";
import type {
  ConnectorOAuthProfile,
  ConnectorServiceId,
} from "../../connectors/connector-catalog.ts";
import type { ProbeVerdict } from "../../connectors/credential-probe.ts";
import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/index.ts";
import type { MondayFetch } from "../../connectors/monday-sync.ts";
import type { ContinuityEntry } from "../../extensions/continuity/continuity-table.ts";
import type { ReachRunner } from "../../extensions/extension-reach.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";

import type { ClientKind } from "../server/client-kind.ts";
export type ConnectorRpcHit = { kind: "hit"; value: unknown };

/** One OAuth provider's client credentials plus the help text shown when they are missing. */
export interface OAuthClientConfig {
  /** Empty string when unset — the fail-closed guard in `connectorAuthOAuthPkce` keys off exactly this. */
  readonly clientId: string;
  readonly emptyClientIdMessage: string;
  /** Present when the provider has a config-driven client secret AND it is set. */
  readonly clientSecret?: string;
  /** Present when the provider's `clientSecret` is `required` (for the missing-secret error). */
  readonly clientSecretMissingHelp?: string;
}

/**
 * Resolves a provider's OAuth client config.
 *
 * Production uses the `Config`-backed resolver in `auth/oauth.ts`. Tests inject one so the
 * fail-closed guards can be proven directly, instead of depending on `Config`'s
 * module-load env snapshot — which is only blankable by the FIRST test file in a
 * process to import `config.ts`, and therefore silently stops working in a combined
 * run (see issue #812).
 */
export type OAuthClientConfigResolver = (profile: ConnectorOAuthProfile) => OAuthClientConfig;

export type ConnectorRpcHandlerContext = {
  rec: Record<string, unknown> | undefined;
  vault: NimbusVault;
  localIndex: LocalIndex;
  openUrl: (url: string) => Promise<void>;
  syncScheduler: SyncScheduler | undefined;
  connectorMesh: LazyConnectorMesh | undefined;
  /**
   * The host OS, passed in rather than read from `process.platform` here (PAL): `connector.addMcp`'s
   * per-OS path rules read it. Supplied by the one production caller (`ipc/server/dispatchers.ts`);
   * `connector.addMcp` REFUSES without it rather than guessing, and no other method reads it.
   */
  platform?: NodeJS.Platform;
  /** The sandbox runner `connector.addMcp`'s prompt describes the network reach from. */
  sandboxRunner?: ReachRunner;
  notify?: (method: string, params: Record<string, unknown>) => void;
  /**
   * Test seam. Omitted in production, where `auth.ts` falls back to its
   * `Config`-backed `oauthClientConfigForProvider`.
   */
  resolveOAuthClientConfig?: OAuthClientConfigResolver;
  /**
   * Test seam. Omitted in production, where `auth-verify.ts` falls back to the real
   * `runCredentialProbe`. Injected rather than `mock.module`-ed: `mock.module`
   * is process-global and contaminates the combined Linux CI run.
   */
  runCredentialProbe?: (
    serviceId: ConnectorServiceId,
    creds: Record<string, string>,
  ) => Promise<ProbeVerdict | null>;
  /**
   * Test seam. Omitted in production, where `auth-verify.ts` appends one `sync`-class egress row
   * (`method: "connector.credentialProbe"`) through `recordSyncEgress` on the index's database
   * before any probe request (I29). Injected only to prove the fail-closed arm.
   */
  appendProbeEgress?: (serviceId: ConnectorServiceId) => void;
  /** Test seam: the request `connector.auth monday` makes. */
  mondayFetch?: MondayFetch;
  /** Test seam: the requests `connector.auth azure_devops` makes. */
  azureDevopsFetch?: AdoFetch;
  /**
   * Test seam. Omitted in production, where `auth.ts` runs the real `runPKCEFlow` — a loopback
   * callback server, the owner's browser, and the provider's token endpoint. Injected so the half
   * of `connectorAuthOAuthPkce` AFTER the exchange (the shared Google/Microsoft key mirror, the
   * scheduler registration, the reported scopes) and the exact options handed to the flow can be
   * proven with no browser round-trip and no network, for the reason `runCredentialProbe` is.
   */
  runPkceFlow?: (options: PKCEOptions) => Promise<PKCEResult>;
  /**
   * Test seam. Omitted in production, where `connector.addMcp` resolves a bare command name on
   * `PATH` with `Bun.which` (`config.ts`'s `defaultUserMcpWhich`).
   */
  resolveCommand?: (cmd: string) => string | null;
  /**
   * Test seam. Omitted in production, where `connector.addMcp` canonicalises paths with
   * `realpathSync.native` (`config.ts`'s `defaultUserMcpRealpath`) — never the JS
   * `realpathSync`, which keeps the caller's case and 8.3 spelling. Throws when the path is
   * missing.
   */
  realpath?: (p: string) => string;
  /**
   * The kind the calling connection declared. Registering a user MCP server WITH a write directory
   * needs `cli` or `ui` (I15, AD5b; owner ruling OR-AD-33). Absent is treated as undeclared.
   */
  clientKind?: ClientKind;
  /** True once the human-only consent wrapper turned a non-human approval into a decline. */
  agentAnswerWasNonHuman?: () => boolean;
  /**
   * The gateway composition's continuity table, which `connector.remove`'s extension-backed refusal
   * binds through. Absent means the production default.
   */
  continuityTable?: readonly ContinuityEntry[];
  /**
   * Test seam. Omitted in production, where `connector.remove` asks `extensionIdBackingServiceId`
   * over `continuityTable`. Returns the extension id that backs a connector id (refused as
   * `ERR_CONNECTOR_IS_EXTENSION`), or `undefined`.
   */
  extensionBackingId?: (serviceId: string) => string | undefined;
};
