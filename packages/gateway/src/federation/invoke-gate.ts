import type { Database } from "bun:sqlite";
import { serviceIdForToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import type { QuorumVote } from "../engine/quorum/quorum-coordinator.ts";
import { appendTeamVaultAudit, type TeamVaultDecision } from "../teamvault/team-vault-audit.ts";
import type { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import { shownInputs, shownWords } from "./shown-text.ts";

export interface QuorumRuleLite {
  readonly approvers: number;
  readonly windowSeconds: number;
}
export interface QuorumOutcomeLite {
  readonly outcome: "approved" | "denied" | "failed";
  readonly approvers: readonly string[];
}

export interface InvokeGateCtx {
  readonly db: Database;
  readonly store: TeamVaultStore;
  /** [hitl.quorum] lookup for the bound tool's action-type; undefined → no quorum. */
  readonly quorumFor: (toolId: string) => QuorumRuleLite | undefined;
  /** Ask for the votes (`QuorumCoordinator.collect`): what each voter is shown, and for how long. */
  readonly runQuorum: (vote: QuorumVote, windowSeconds: number) => Promise<QuorumOutcomeLite>;
  /**
   * Execute the tool on the anchor. The secret is fetched from the OS Vault and injected
   * INSIDE this callback (the anchor's wiring), so it is never in this gate's scope (I19).
   */
  readonly runTool: (input: {
    entry: string;
    service: string;
    toolId: string;
    args: unknown;
  }) => Promise<unknown>;
  readonly now?: () => number;
  /** I18: when identity is enabled, the anchor operator must be valid to serve a team credential. */
  readonly identity?: { readonly enabled: boolean; readonly isOperatorValid: () => boolean };
  /** I26: confines connector write tool ids (warehouse/BI ∪ GitOps/ML) to the local executor I2 path
   *  — when this returns true for the requested toolId, the federated peer invoke is rejected
   *  fail-closed (opaque), before grant/quorum. Omitted → no write confinement (back-compat). */
  readonly isWriteForbiddenToolId?: (toolId: string) => boolean;
  /** I26: connector tools that run CALLER-DIRECTED CODE on this machine (such as
   *  `iac_terraform_plan`: `isConnectorCodeExecutionToolId`) — when this returns true for the
   *  requested toolId, the federated peer invoke is rejected fail-closed (opaque), before identity,
   *  grant, quorum and runTool. REQUIRED, unlike the write predicate above (which predates I26 and
   *  stayed optional for back-compat): a federated invoke ctx cannot be built without deciding. */
  readonly isCodeExecutionForbiddenToolId: (toolId: string) => boolean;
  /** I22: the org policy's connector allowlist, asked of the connector the granted team-vault entry
   *  names AND of the server the requested listed key belongs to, when that is another one (see
   *  `connectorsRunBy`); the invoke is refused unless every one of them is allowed. The tool runs
   *  in an ephemeral connector off the mesh whose policy filter would otherwise drop it, so the
   *  gate asks the policy itself. REQUIRED, and the policy gate's own per-call predicate
   *  (`connectorAllowPredicate`), never a value captured at boot. */
  readonly isConnectorAllowed: (service: string) => boolean;
  /** Wave 7b deferral: when identity is enabled, returns the resolved identity subject for audit
   *  enrichment. Omitted → the audit row carries no identity_subject (no sentinel). */
  readonly resolveIdentitySubject?: () => string | undefined;
}

export interface InboundInvoke {
  readonly peerId: string;
  readonly entry: string;
  readonly toolId: string;
  readonly args: unknown;
  readonly purpose: string;
  /** Fires when the peer hangs up: what the votes allowed meanwhile no longer runs. */
  readonly gone?: AbortSignal | undefined;
}

export type InvokeResult =
  | { readonly kind: "ok"; readonly result: unknown }
  | {
      readonly kind: "error";
      readonly error: "no_grant" | "inputs_too_long" | "quorum_failed" | "quorum_denied";
    };

function audit(
  ctx: InvokeGateCtx,
  q: InboundInvoke,
  decision: TeamVaultDecision,
  approvers?: readonly string[],
): void {
  const identitySubject = ctx.resolveIdentitySubject?.();
  appendTeamVaultAudit(ctx.db, {
    principal: { kind: "peer", peerId: q.peerId },
    entry: q.entry,
    toolId: q.toolId,
    decision,
    timestamp: (ctx.now ?? Date.now)(),
    ...(approvers === undefined ? {} : { approvers }),
    ...(identitySubject === undefined ? {} : { identitySubject }),
  });
}

/**
 * I22: every connector whose tool a granted invoke can run. The anchor runs the peer's key exactly as
 * the session's client lists it (`session.callListed`), and a client can carry more than the entry's
 * server: the github spawner registers `github_actions` beside `github`, so the listed key
 * `github_actions_gha_run_list` runs on a `github` entry's session. The server a key belongs to is
 * attributed by `serviceIdForToolKey`, the function the mesh's own policy filter uses.
 */
function connectorsRunBy(entryService: string, toolId: string): readonly string[] {
  const keyService = serviceIdForToolKey(toolId);
  return keyService === undefined || keyService === entryService
    ? [entryService]
    : [entryService, keyService];
}

/**
 * I22: the opaque refusal when the org policy's allowlist blocks any connector the invoke could run
 * a tool of, audited as `connector_blocked`; `undefined` when it allows them all. One function for
 * both of the gate's checks, before quorum and after it, so neither copy can drift from the other.
 */
function refuseBlockedConnector(
  ctx: InvokeGateCtx,
  q: InboundInvoke,
  entryService: string,
  approvers?: readonly string[],
): InvokeResult | undefined {
  if (connectorsRunBy(entryService, q.toolId).every((s) => ctx.isConnectorAllowed(s))) {
    return undefined;
  }
  audit(ctx, q, "connector_blocked", approvers);
  return { kind: "error", error: "no_grant" }; // opaque — never reveal the policy
}

/** The votes a rule asks for, then the allowlist again; `undefined` when nothing refuses the run. */
async function refusedByQuorum(
  ctx: InvokeGateCtx,
  q: InboundInvoke,
  entryService: string,
  rule: QuorumRuleLite,
): Promise<InvokeResult | undefined> {
  // Nobody votes on inputs that they could not read in full.
  const inputs = shownInputs(q.args);
  if (inputs === undefined) {
    audit(ctx, q, "inputs_too_long");
    return { kind: "error", error: "inputs_too_long" };
  }
  const { peerId, entry, toolId } = q;
  const purpose = shownWords(q.purpose);
  const outcome = await ctx.runQuorum(
    { peerId, entry, toolId, purpose, inputs, approversNeeded: rule.approvers },
    rule.windowSeconds,
  );
  if (outcome.outcome === "denied") {
    audit(ctx, q, "quorum_denied", outcome.approvers);
    return { kind: "error", error: "quorum_denied" };
  }
  // A quorum that was met too late, after the peer hung up, runs nothing: it is not a yes any more.
  if (outcome.outcome !== "approved" || q.gone?.aborted === true) {
    audit(ctx, q, "quorum_failed", outcome.approvers);
    return { kind: "error", error: "quorum_failed" };
  }
  // And again after the quorum's wait: a bundle verified meanwhile applies to this run too.
  return refuseBlockedConnector(ctx, q, entryService, outcome.approvers);
}

/**
 * I19 — the ONLY path that consumes a team-vault credential. identity → RBAC → the I22 connector
 * allowlist → quorum → the allowlist again → run-with-injected-secret, behind the two I26 tool-id
 * refusals (a connector write; a connector tool that runs caller-directed code), which come first.
 * Returns only `{ result }`; the secret never enters this scope and is never placed in any outbound
 * payload. Every outcome is audited.
 */
export async function answerFederatedInvoke(
  ctx: InvokeGateCtx,
  q: InboundInvoke,
): Promise<InvokeResult> {
  if (ctx.isWriteForbiddenToolId?.(q.toolId) === true) {
    audit(ctx, q, "write_forbidden");
    return { kind: "error", error: "no_grant" }; // opaque — never reveal write confinement
  }
  // A peer must never choose what code runs on this machine — the one federated path that runs a
  // command here (I24's preflight) takes it from local config only, behind the owner's HITL.
  if (ctx.isCodeExecutionForbiddenToolId(q.toolId)) {
    audit(ctx, q, "code_execution_forbidden");
    return { kind: "error", error: "no_grant" }; // opaque — never reveal execution confinement
  }
  if (ctx.identity?.enabled === true && !ctx.identity.isOperatorValid()) {
    audit(ctx, q, "identity_invalid");
    return { kind: "error", error: "no_grant" }; // opaque (no identity-state leak)
  }

  const entryDef = ctx.store.getEntry(q.entry);
  if (entryDef === undefined || !ctx.store.checkGrant(q.entry, q.peerId, q.toolId)) {
    audit(ctx, q, "no_grant"); // opaque whether entry exists or grant is missing
    return { kind: "error", error: "no_grant" };
  }

  // I22: asked before quorum asks anyone to vote on a connector the policy blocks.
  const blocked = refuseBlockedConnector(ctx, q, entryDef.service);
  if (blocked !== undefined) return blocked;

  const rule = ctx.quorumFor(q.toolId);
  if (rule !== undefined) {
    const refused = await refusedByQuorum(ctx, q, entryDef.service, rule);
    if (refused !== undefined) return refused;
  }

  let result: unknown;
  try {
    result = await ctx.runTool({
      entry: q.entry,
      service: entryDef.service,
      toolId: q.toolId,
      args: q.args,
    });
  } catch (e) {
    audit(ctx, q, "tool_failed"); // it may have used the credential before it failed
    throw e;
  }
  audit(ctx, q, "answered");
  return { kind: "ok", result };
}

// ---------------------------------------------------------------------------
// Local-operator list path (Wave 7b — data-warehouse sync)
// ---------------------------------------------------------------------------

export interface LocalOperatorListCtx {
  readonly db: Database;
  readonly store: Pick<TeamVaultStore, "getEntry">;
  readonly runListTool: (input: {
    entry: string;
    service: string;
    listToolId: string;
  }) => Promise<unknown[]>;
  readonly now?: () => number;
  /** I18: when identity is enabled, the local operator must be valid to serve a team credential. */
  readonly identity?: { readonly enabled: boolean; readonly isOperatorValid: () => boolean };
  /** Wave 7b deferral: when identity is enabled, returns the resolved identity subject for audit
   *  enrichment. Omitted → the audit row carries no identity_subject (no sentinel). */
  readonly resolveIdentitySubject?: () => string | undefined;
}

export interface LocalOperatorListRequest {
  readonly entry: string;
  readonly service: string;
  readonly listToolId: string;
}

export type LocalOperatorListResult =
  | { readonly kind: "ok"; readonly items: readonly unknown[] }
  | { readonly kind: "error"; readonly error: "no_grant" | "identity_invalid" };

/** The local owner's audit row, for the two local-operator paths below. */
function auditLocalOperator(
  db: Database,
  entry: string,
  toolId: string,
  decision: TeamVaultDecision,
  timestamp: number,
  identitySubject?: string,
): void {
  appendTeamVaultAudit(db, {
    principal: { kind: "localOperator" },
    entry,
    toolId,
    decision,
    timestamp,
    ...(identitySubject === undefined ? {} : { identitySubject }),
  });
}

/**
 * I19 — local-operator variant of the team-vault gate. The local owner (not a remote peer) requests
 * a paginated list over a team-credentialed connector. Unlike the peer path, identity failures are
 * returned with a DISTINCT error (`identity_invalid`) because no cross-principal leak is possible on
 * the operator's own machine. The peer path remains OPAQUE (returns `no_grant` for identity failures)
 * to prevent state leaks across trust boundaries.
 */
export async function answerLocalOperatorList(
  ctx: LocalOperatorListCtx,
  req: LocalOperatorListRequest,
): Promise<LocalOperatorListResult> {
  const ts = (ctx.now ?? Date.now)();
  if (ctx.identity?.enabled === true && !ctx.identity.isOperatorValid()) {
    auditLocalOperator(ctx.db, req.entry, req.listToolId, "identity_invalid", ts);
    return { kind: "error", error: "identity_invalid" };
  }
  const entryDef = ctx.store.getEntry(req.entry);
  if (entryDef?.service !== req.service) {
    auditLocalOperator(ctx.db, req.entry, req.listToolId, "no_grant", ts);
    return { kind: "error", error: "no_grant" };
  }
  const items = await ctx.runListTool({
    entry: req.entry,
    service: req.service,
    listToolId: req.listToolId,
  });
  auditLocalOperator(
    ctx.db,
    req.entry,
    req.listToolId,
    "answered",
    ts,
    ctx.resolveIdentitySubject?.(),
  );
  return { kind: "ok", items };
}

// ---------------------------------------------------------------------------
// Local-operator single-tool invoke path (connector writes — warehouse/BI ∪ GitOps/ML)
// ---------------------------------------------------------------------------

export interface LocalOperatorInvokeCtx {
  readonly db: Database;
  readonly store: Pick<TeamVaultStore, "getEntry">;
  readonly runTool: (input: {
    entry: string;
    service: string;
    toolId: string;
    args: unknown;
  }) => Promise<unknown>;
  readonly now?: () => number;
  /** I18: when identity is enabled, the local operator must be valid to serve a team credential. */
  readonly identity?: { readonly enabled: boolean; readonly isOperatorValid: () => boolean };
  /** Wave 7b deferral: when identity is enabled, returns the resolved identity subject for audit
   *  enrichment. Omitted → the audit row carries no identity_subject (no sentinel). */
  readonly resolveIdentitySubject?: () => string | undefined;
}

export interface LocalOperatorInvokeRequest {
  readonly entry: string;
  readonly service: string;
  readonly toolId: string;
  readonly args: unknown;
}

export type LocalOperatorInvokeResult =
  | { readonly kind: "ok"; readonly result: unknown }
  | { readonly kind: "error"; readonly error: "no_grant" | "identity_invalid" };

/**
 * I19 — local-operator single-tool variant of the team-vault gate (connector writes). The local owner
 * runs ONE team-credentialed tool (a connector write — warehouse/BI ∪ GitOps/ML) after clearing the
 * executor I2 HITL gate upstream. Unlike `answerFederatedInvoke`, no `isWriteForbiddenToolId` confinement applies — write
 * tool ids ARE allowed here (this is the sanctioned local write path). Identity failures return a
 * DISTINCT `identity_invalid` (no cross-principal leak on the owner's own machine).
 */
export async function answerLocalOperatorInvoke(
  ctx: LocalOperatorInvokeCtx,
  req: LocalOperatorInvokeRequest,
): Promise<LocalOperatorInvokeResult> {
  const ts = (ctx.now ?? Date.now)();
  if (ctx.identity?.enabled === true && !ctx.identity.isOperatorValid()) {
    auditLocalOperator(ctx.db, req.entry, req.toolId, "identity_invalid", ts);
    return { kind: "error", error: "identity_invalid" };
  }
  const entryDef = ctx.store.getEntry(req.entry);
  if (entryDef?.service !== req.service) {
    auditLocalOperator(ctx.db, req.entry, req.toolId, "no_grant", ts);
    return { kind: "error", error: "no_grant" };
  }
  const result = await ctx.runTool({
    entry: req.entry,
    service: req.service,
    toolId: req.toolId,
    args: req.args,
  });
  auditLocalOperator(ctx.db, req.entry, req.toolId, "answered", ts, ctx.resolveIdentitySubject?.());
  return { kind: "ok", result };
}
