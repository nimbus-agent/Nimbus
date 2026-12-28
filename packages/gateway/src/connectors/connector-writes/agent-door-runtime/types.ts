// What the agent door is given and what it answers (Phase 28 AD3a-2a, AD5a). Declarations only.

import type { Database } from "bun:sqlite";
import type { UserMcpCallFacts } from "../../../engine/types.ts";
import type {
  ActionBasis,
  ActionDescription,
  ActionVerdict,
} from "../../../mcp-sink/capture-types.ts";
import type { EnforcedPolicy } from "../../../policy/policy-gate.ts";
import type { ConnectorWriteRow, TribalKbConfig } from "../types.ts";

/** What the door asks of the user-MCP policy; false when the accessor is absent or throws. */
export interface UserMcpPolicyContext {
  /** `user_mcp_model_access` per the LIVE resolved policy. */
  userMcpModelAccessAllowed(): boolean;
}

/** What the runtime reads; every member is read at the call. */
export interface AgentDoorDeps {
  readonly db: Database;
  /** The LIVE resolved policy (I22); `undefined`, or a throw, is "cannot tell" and refuses. */
  readonly enforcedPolicy: () => EnforcedPolicy | undefined;
  /** One first-party server's raw listing, or `undefined` (late-bound to the mesh in production). */
  readonly listServerTools: (
    service: string,
  ) => Promise<Readonly<Record<string, unknown>> | undefined>;
  /**
   * One registered user-MCP server's STRIPPED listing (`description` and `inputSchema` per tool,
   * keys `<serviceId>_<tool>`), or `undefined` (late-bound to the mesh in production). Absent or a
   * throw reads as "cannot be listed now": refused, never marked. It may START the sandboxed
   * server, so it is called only for a tool the owner approved for agents by name.
   */
  readonly listUserMcpDefinitions?: (
    serviceId: string,
  ) => Promise<Readonly<Record<string, unknown>> | undefined>;
  /**
   * What the owner's prompt says about a server's network reach when the OS cannot limit it host by
   * host (the registration prompt's own note); `undefined` when it can, or when unknown.
   */
  readonly userMcpNetworkNote?: (netHosts: readonly string[]) => string | undefined;
  /** The `[tribal]` KB destinations, read per call; a throw refuses a KB-capable row. */
  readonly tribalKbConfig: () => TribalKbConfig | undefined;
  /** The user-MCP policy read: whether `user_mcp_model_access` is on in the LIVE resolved policy. */
  readonly userMcpPolicy: UserMcpPolicyContext;
  readonly isServiceConfigured: (service: string) => Promise<boolean>;
  readonly now: () => number;
  /** Credential scopes per service, for the scope-gated writes; absent makes no claim. */
  readonly grantedScopes?: () => Readonly<Record<string, string | undefined>> | undefined;
  /** Test seam; production uses the write table. */
  readonly rows?: readonly ConnectorWriteRow[];
}

/** The answer of {@link AgentDoor.verifyDefinition}: the shape the capture gate is injected with. */
export type DefinitionVerification =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "ERR_AGENT_TOOL_SUSPENDED" | "ERR_CAPTURE_ACTION_NOT_PROPOSABLE";
      readonly detail: string;
    };

/**
 * What the owner's prompt showed about a user-MCP call (AD5a review round 2): the registration's
 * creation time and the full definition hash of the approval. The post-answer check refuses when
 * the world is no longer the one shown.
 */
export interface UserMcpCallBinding {
  readonly registeredAt: number;
  readonly definitionSha256: string;
}

export interface AgentDoor {
  /** Synchronous, database reads only: never lists a connector. */
  verdict(actionType: string): ActionVerdict;
  /** The destination refusal for the basis the verdict gave (`undefined` allows; a throw refuses). */
  refusal(
    actionType: string,
    input: Readonly<Record<string, unknown>>,
    basis: ActionBasis | undefined,
  ): string | undefined;
  /**
   * Lists the action's service once and checks the approved tool's definition against it.
   * `proposedAt` (the approval and the post-answer veto pass the stored proposal's `createdAt`; a
   * submit passes none) refuses, for a user-MCP type, a proposal queued against an EARLIER
   * registration of the same server id. `shown` (the post-answer check of a user-MCP call) also
   * refuses a registration that is not the one the prompt showed and an approval whose hash is not
   * the one the prompt showed.
   */
  verifyDefinition(
    actionType: string,
    proposedAt?: number,
    shown?: UserMcpCallBinding,
  ): Promise<DefinitionVerification>;
  /**
   * The facts the owner's prompt shows for a user-MCP call (AD5a, D-6), read now. An `approved`
   * basis lists the server once, runs the definition check on that listing and takes the description
   * from the entry whose hash it just compared; a failed check is a refusal (no prompt).
   * `proposedAt` is the stored proposal's creation time.
   */
  userMcpCallFacts(
    actionType: string,
    basis: ActionBasis,
    proposedAt: number,
  ): Promise<UserMcpCallFactsOutcome>;
  /** The types `capture.status` advertises now: approved, configured, sorted. */
  acceptedTypes(): Promise<readonly string[]>;
  /**
   * What `capture.describe` returns (AD3a-2b). `undefined`: the summary, from database and Vault
   * reads only, never a listing. Named types: one entry each, in order; an approved type is listed
   * (its service once per call) and described only after the SAME post-listing check
   * `verifyDefinition` runs, so a described type has passed, in this call, what a submit checks.
   */
  describe(actionTypes: readonly string[] | undefined): Promise<readonly ActionDescription[]>;
}

/** The answer of {@link AgentDoor.userMcpCallFacts}. */
export type UserMcpCallFactsOutcome =
  | { readonly ok: true; readonly facts: UserMcpCallFacts }
  | {
      readonly ok: false;
      readonly code?: "ERR_AGENT_TOOL_SUSPENDED";
      readonly detail: string;
    };
