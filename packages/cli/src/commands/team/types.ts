/** The parsed `nimbus team` request, and the slice of the IPC client each part needs. */

export type TeamCommand =
  | { kind: "discover" }
  | { kind: "pair"; host: string; port?: number; code: string }
  | { kind: "namespacePublish"; name: string; filters: Array<{ kind: string; value: string }> }
  | { kind: "namespaceGrant"; namespace: string; peerId: string; role: string; standing: boolean }
  | { kind: "namespaceRevoke"; namespace: string; peerId: string }
  | { kind: "query"; namespace: string; peerId: string; purpose: string }
  | { kind: "whoKnows"; peerId: string; query: string }
  | { kind: "consent"; requestId: string; approved: boolean }
  | { kind: "listen" }
  // Team Vault (Slice 2)
  | { kind: "vaultPut"; entry: string; service: string; secrets: Record<string, string> }
  | { kind: "vaultGrant"; entry: string; peerId: string; toolId: string }
  | { kind: "vaultRevoke"; entry: string; peerId: string; toolId: string }
  | { kind: "vaultList" }
  | {
      kind: "invoke";
      peerId: string;
      entry: string;
      toolId: string;
      purpose: string;
      args: unknown;
    }
  | {
      kind: "delegate";
      delegatePeer: string;
      scopeKind: string;
      scopeValue: string;
      expires: number;
    }
  | { kind: "delegations" }
  | { kind: "respond"; requestId: string; approved: boolean; as: string }
  | { kind: "audit"; namespace: string; purpose: string; sinceMs: number }
  | { kind: "purge"; externalId: string; yes: boolean };

/** Minimal IPC surface the team-vault/invoke/delegation subcommands need (injectable for tests). */
export interface TeamRpcClient {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
}

/**
 * The full client surface the connect → dispatch → disconnect orchestration needs: {@link
 * TeamRpcClient} plus the connection lifecycle and notification registration. {@link IPCClient}
 * satisfies it; injectable so {@link dispatchTeamCommand} / {@link runTeamWithIo} / the consent
 * listener are unit-testable with a fake.
 */
export interface TeamClient extends TeamRpcClient {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  onNotification(method: string, handler: (params: unknown) => void): void;
}

/** The `confirm`-shaped prompt the consent listener uses, injected so the decision logic is unit-testable. */
export type ConfirmPrompt = (opts: { message: string }) => Promise<boolean | symbol>;
