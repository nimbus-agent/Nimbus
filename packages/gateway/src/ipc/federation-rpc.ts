import { isConnectorCodeExecutionToolId } from "../connectors/connector-code-execution-tool-ids.ts";
import { isConnectorWriteOrPrepareToolId } from "../connectors/connector-write-registry.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { delegatedApprovalBroker } from "../engine/delegated-approval-broker.ts";
import { quorumCoordinator } from "../engine/quorum/quorum-singleton.ts";
import { answerFederatedAuditExport } from "../federation/audit-export.ts";
import { federationConsent } from "../federation/consent-broker.ts";
import { SessionConsentCache } from "../federation/consent-cache.ts";
import { scoreExpertise } from "../federation/expertise.ts";
import { answerFederatedInvoke } from "../federation/invoke-gate.ts";
import { NamespaceStore } from "../federation/namespace-store.ts";
import { preflightConsent } from "../federation/preflight-consent-broker.ts";
import { answerFederatedPreflight, type PreflightGateCtx } from "../federation/preflight-gate.ts";
import type { ConsentPrompter } from "../federation/query-gate.ts";
import { answerFederatedQuery } from "../federation/query-gate.ts";
import { questionWindowMs, TOOL_RUN_MS, WAY_BACK_MS } from "../federation/question-window.ts";
import { probeResourceRecency } from "../federation/resource-probe.ts";
import type {
  ExpertiseRequest,
  FederatedQueryRequest,
  FederationRole,
  NamespaceFilter,
} from "../federation/types.ts";
import { servePolicy } from "../policy/policy-distribution.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import { forwardShare, receiveForwardedShare } from "../share/share-forward.ts";
import { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import {
  dispatchByMethod,
  type RpcMethodHandler,
  type RpcMissOrHit,
} from "./_lib/dispatch-by-method.ts";
import { askExpertise, askInvoke, askNamespace, mergedTeamAudit } from "./federation-rpc/asker.ts";
import {
  answererOf,
  type FederationMethod,
  requireFederationCaller,
} from "./federation-rpc/callers.ts";
import {
  asRecord,
  type FederationRpcContext,
  FederationRpcError,
  peerGone,
  requireString,
} from "./federation-rpc/context.ts";
import { purgeForPeer } from "./federation-rpc/purge.ts";

// One session-scoped consent cache per process. Shared across calls (the dispatcher is per-call).
const sessionConsent = new SessionConsentCache();

export {
  type FederationCaller,
  type FederationRpcContext,
  FederationRpcError,
} from "./federation-rpc/context.ts";

function parseFilters(raw: unknown): NamespaceFilter[] {
  if (!Array.isArray(raw)) throw new FederationRpcError(-32602, "ERR_INVALID_PARAMS: filters[]");
  return raw.map((f) => {
    const r = asRecord(f);
    const kind = requireString(r, "kind");
    if (kind !== "service" && kind !== "type" && kind !== "tag") {
      throw new FederationRpcError(-32602, `ERR_INVALID_PARAMS: bad filter kind ${kind}`);
    }
    return { kind, value: requireString(r, "value") };
  });
}

/** Routes consent round-trips through the broker singleton.
 *  The broker broadcasts federation.consentRequest itself (via its setBroadcast channel) and
 *  resolves when the owner calls federation.consentRespond.
 *  The broker and the gate give up together, after consentTimeoutMs: a later answer finds nothing
 *  waiting, and silence is a timeout (→ timeout_waiting_for_consent), never remembered as a no.
 *  The question stays open when the peer hangs up, unlike the others: the owner's answer is
 *  remembered, so the peer's next query has it. */
function makePrompter(ctx: FederationRpcContext): ConsentPrompter {
  return async (input) => {
    const verdict = await federationConsent.requestVerdict(input, ctx.consentTimeoutMs);
    return verdict === "no_answer" ? "timeout" : verdict;
  };
}

export async function dispatchFederationRpc(
  method: string,
  params: unknown,
  ctx: FederationRpcContext,
): Promise<RpcMissOrHit> {
  requireFederationCaller(method, ctx.caller);
  const store = new NamespaceStore(ctx.db);
  return dispatchByMethod<FederationRpcContext>(method, params, ctx, {
    "federation.discover": async () => {
      const peers = await ctx.discovery.list();
      return { peers };
    },
    "federation.peers": () => {
      return { peers: ctx.pairing.listPeers() };
    },
    "federation.pair": async (p) => {
      const rec = asRecord(p);
      const host = requireString(rec, "host");
      const code = requireString(rec, "code");
      const port = typeof rec["port"] === "number" ? rec["port"] : 7475;
      const peerId = await ctx.pairing.initiatePair(host, port, code);
      return { peerId };
    },
    "federation.namespace.publish": (p) => {
      const rec = asRecord(p);
      const name = requireString(rec, "name");
      const def = store.publish(name, parseFilters(rec["filters"]));
      return { namespace: def.name, filters: def.filters };
    },
    "federation.namespace.grant": (p) => {
      const rec = asRecord(p);
      const role = requireString(rec, "role");
      if (role !== "owner" && role !== "editor" && role !== "viewer") {
        throw new FederationRpcError(
          -32602,
          `ERR_INVALID_PARAMS: bad role ${role}; use viewer, editor or owner`,
        );
      }
      const narrowedRole: FederationRole = role;
      store.grant(
        requireString(rec, "namespace"),
        requireString(rec, "peerId"),
        narrowedRole,
        rec["standingConsent"] === true,
      );
      return { ok: true };
    },
    "federation.namespace.revoke": (p) => {
      const rec = asRecord(p);
      const namespace = requireString(rec, "namespace");
      store.revoke(namespace, requireString(rec, "peerId"));
      // Revocation invalidates any cached session consent immediately (acceptance criterion 4).
      sessionConsent.invalidateNamespace(namespace);
      return { ok: true };
    },
    "federation.query": async (p) => {
      const rec = asRecord(p);
      const request: FederatedQueryRequest = {
        namespace: requireString(rec, "namespace"),
        purpose: requireString(rec, "purpose"),
        ...(Array.isArray(rec["types"])
          ? { types: rec["types"].filter((t): t is string => typeof t === "string") }
          : {}),
      };
      return answerFederatedQuery(
        {
          db: ctx.db,
          store,
          consentCache: sessionConsent,
          prompt: makePrompter(ctx),
          consentTimeoutMs: ctx.consentTimeoutMs,
          ...(ctx.identityGuard === undefined ? {} : { identity: ctx.identityGuard }),
        },
        { peerId: requireString(rec, "peerId"), request },
      );
    },
    // Anchor/answerer-side: serve THIS gateway's FEDERATION-only, METADATA-only audit slice so the
    // team can build a merged audit view. Leak-proof — only `federation.%` action types, NEVER
    // `action_json`. Consent-gated IDENTICALLY to federation.query (I18 identity guard → namespace
    // grant → standing/cached/prompted consent) via answerFederatedAuditExport; fail-closed on any
    // unmet gate. `peerId` is the NaCl-authenticated session id forced by the LAN transport (I17/R1).
    "federation.auditExport": async (p) => {
      const rec = asRecord(p);
      const sinceMsRaw = rec["sinceMs"];
      const sinceMs = typeof sinceMsRaw === "number" ? sinceMsRaw : 0;
      return answerFederatedAuditExport(
        {
          db: ctx.db,
          store,
          consentCache: sessionConsent,
          prompt: makePrompter(ctx),
          consentTimeoutMs: ctx.consentTimeoutMs,
          ...(ctx.identityGuard === undefined ? {} : { identity: ctx.identityGuard }),
        },
        {
          peerId: requireString(rec, "peerId"),
          namespace: requireString(rec, "namespace"),
          purpose: requireString(rec, "purpose"),
          sinceMs,
        },
      );
    },
    // Asker-side: the team-wide merged federation audit. Local-only entrypoint.
    "team.auditMerged": async (p) => mergedTeamAudit(ctx, asRecord(p)),
    "federation.consentRespond": (p) => {
      const rec = asRecord(p);
      const requestId = requireString(rec, "requestId");
      if (typeof rec["approved"] !== "boolean") {
        throw new FederationRpcError(-32602, "ERR_INVALID_PARAMS: approved must be a boolean");
      }
      const matched = federationConsent.respond(requestId, rec["approved"]);
      return { ok: true, matched };
    },
    "federation.expertise": (p) => {
      const rec = asRecord(p);
      const req: ExpertiseRequest = {
        query: requireString(rec, "query"),
        purpose: requireString(rec, "purpose"),
      };
      return scoreExpertise(ctx.db, req);
    },
    // Cloud janitor (Slice 6b): content-free resource-recency probe. Like expertise, this returns
    // only a coarse, leak-proof answer (touched + whole-days recency) and requires no per-namespace
    // grant — it never exposes item bodies. Scored locally against this gateway's own index.
    "federation.probe": (p) => {
      const rec = asRecord(p);
      return probeResourceRecency(ctx.db, { resourceRef: requireString(rec, "resourceRef") });
    },
    // Blast-radius preflight (Slice 6b, I24). Routes ONLY through answerFederatedPreflight — the
    // command is resolved from LOCAL config + gated by the LOCAL owner's HITL approval; the caller
    // never supplies it. Fail-closed if this gateway isn't configured to serve preflights.
    "federation.preflight": (p) => {
      const rec = asRecord(p);
      if (ctx.preflight === undefined) {
        throw new FederationRpcError(
          -32603,
          "ERR_PREFLIGHT_UNAVAILABLE: not configured to serve preflights",
        );
      }
      const surfaceRaw = rec["changedSurface"];
      const changedSurface = Array.isArray(surfaceRaw)
        ? surfaceRaw.filter((s): s is string => typeof s === "string")
        : [];
      const gateCtx: PreflightGateCtx =
        ctx.identityGuard === undefined
          ? ctx.preflight
          : { ...ctx.preflight, identity: ctx.identityGuard };
      return answerFederatedPreflight(gateCtx, {
        peerId: requireString(rec, "peerId"),
        namespace: requireString(rec, "namespace"),
        ref: requireString(rec, "ref"),
        changedSurface,
        purpose: requireString(rec, "purpose"),
        waitMs: rec["waitMs"],
        gone: peerGone(ctx),
      });
    },
    // The LOCAL owner's approval response for a pending inbound preflight (broker is local-only
    // state; a remote/unknown requestId simply doesn't match → { matched:false }, harmless).
    "federation.preflightRespond": (p) => {
      const rec = asRecord(p);
      const matched = preflightConsent.respond(
        requireString(rec, "requestId"),
        rec["approved"] === true,
      );
      return { matched };
    },
    // Anchor-side: serve the persisted signed org-policy bundle so paired peers can fetch it.
    // Read-only and public — the bundle is the signed TOML + signature, never a secret (the
    // signature lets peers verify authenticity; I22 enforces verification on the fetching side).
    // Takes no params; returns PolicyBundle | null (null when this gateway holds no policy).
    "federation.policy": () => {
      return servePolicy(new PolicyStore(ctx.db));
    },
    // Asker-side: each of these looks up a paired peer and sends over the wire (see asker.ts).
    "federation.ask": async (p) => askNamespace(ctx, asRecord(p)),
    "federation.askExpertise": async (p) => askExpertise(ctx, asRecord(p)),
    "federation.askInvoke": async (p) => askInvoke(ctx, asRecord(p)),
    // Anchor-side: a teammate asks the trust anchor to run a named team-vault tool. The secret is
    // injected inside teamVault.runTool (never in this scope); I19 gate enforces RBAC + quorum.
    // SECURITY (I17/R1): `peerId` here is NOT trusted from the request body. The LAN transport
    // (federation-server.ts onMessage) overwrites it with the NaCl-authenticated session id BEFORE
    // dispatch — `const forced = { ...body, peerId: peer.peerId }`. The same forcing protects
    // federation.query. These handlers (invoke RBAC subject; *Respond quorum/delegate identity)
    // are therefore spoof-proof over the wire. They MUST only be reached via a transport that forces
    // peerId; never dispatch them with a caller-supplied peerId (see Task 17 local-path note).
    "federation.invoke": async (p) => {
      const rec = asRecord(p);
      if (ctx.teamVault === undefined) {
        throw new FederationRpcError(-32603, "ERR_TEAMVAULT_UNAVAILABLE: not the trust anchor");
      }
      const tv = ctx.teamVault;
      return answerFederatedInvoke(
        {
          db: ctx.db,
          store: new TeamVaultStore(ctx.db),
          quorumFor: tv.quorumFor,
          // The votes end with the rule's window, or earlier when the peer waits less or hangs up.
          runQuorum: (rule) =>
            quorumCoordinator.collect({
              approvers: rule.approvers,
              windowMs: questionWindowMs(
                rule.windowSeconds * 1000,
                rec["waitMs"],
                TOOL_RUN_MS + WAY_BACK_MS,
              ),
              gone: peerGone(ctx),
            }),
          runTool: tv.runTool,
          // I26/D20: a federated peer can NEVER trigger a connector write (warehouse/BI ∪ GitOps/ML)
          // — the invoke gate fail-closed rejects any write-classified tool id. Connector writes
          // execute only behind the LOCAL owner's executor HITL gate (I2); they have no over-the-wire
          // entry point.
          isWriteForbiddenToolId: isConnectorWriteOrPrepareToolId,
          // I26: nor a connector tool that runs caller-directed code on this machine — a terraform
          // plan evaluates the directory the caller names, though it changes nothing.
          isCodeExecutionForbiddenToolId: isConnectorCodeExecutionToolId,
          // I22: the entry's connector, and the server the requested key belongs to, must each be
          // one the org policy allows. The tool runs in its own team-credentialed connector, off the
          // mesh whose policy filter would otherwise drop it.
          isConnectorAllowed: tv.isConnectorAllowed,
          ...(ctx.identityGuard === undefined ? {} : { identity: ctx.identityGuard }),
        },
        {
          peerId: requireString(rec, "peerId"),
          entry: requireString(rec, "entry"),
          toolId: requireString(rec, "toolId"),
          purpose: requireString(rec, "purpose"),
          args: rec["args"],
          gone: peerGone(ctx),
        },
      );
    },
    // One person's vote (I21): the owner's own from this computer, a colleague's from the network.
    "federation.quorumRespond": (p) => {
      const rec = asRecord(p);
      if (typeof rec["approved"] !== "boolean") {
        throw new FederationRpcError(-32602, "ERR_INVALID_PARAMS: approved must be a boolean");
      }
      const matched = quorumCoordinator.respond(
        requireString(rec, "requestId"),
        answererOf(rec, ctx.caller),
        rec["approved"],
      );
      return { ok: true, matched };
    },
    // The owner here decides as somebody's delegate (I20). Never answerable over the wire (I5): the
    // colleague gets the decision as the result of their federation.requestApproval.
    "federation.approvalRespond": (p) => {
      const rec = asRecord(p);
      if (typeof rec["approved"] !== "boolean") {
        throw new FederationRpcError(-32602, "ERR_INVALID_PARAMS: approved must be a boolean");
      }
      const matched = delegatedApprovalBroker.respond(
        requireString(rec, "requestId"),
        answererOf(rec, ctx.caller),
        rec["approved"],
      );
      return { ok: true, matched };
    },
    // Delegate-side: an owner routes a HITL approval to this peer (I20). `peerId` is the OWNER's
    // forced authenticated id (I17/R1). The delegate decides locally and AUDITS its own decision on
    // THIS gateway (so the approval is recorded in both the owner's and the delegate's logs).
    // `outcome` tells the owner's gateway whether the delegate said no or nobody answered: after
    // silence the owner is asked themselves.
    "federation.requestApproval": async (p) => {
      const rec = asRecord(p);
      const actionType = requireString(rec, "actionType");
      const ownerPeerId = requireString(rec, "peerId");
      const end = {
        ms: questionWindowMs(ctx.consentTimeoutMs, rec["waitMs"], WAY_BACK_MS),
        gone: peerGone(ctx),
      };
      const verdict =
        (await ctx.delegateApproval?.({ actionType, ownerPeerId }, end)) ?? "no_answer";
      const approved = verdict === "approved";
      // I4: `hitlStatus` is consent-gate-output-only — never written as approved/rejected outside
      // `executor.gate()`. This row records the *delegate's* answer to a federated request, not a
      // local HITL-gated action, so the row is `not_required` and the decision lives in
      // `federationJson.decision` (the owner's own audit row carries the real gate-set hitlStatus).
      appendAuditEntry(ctx.db, {
        actionType: "hitl.delegate.answered",
        hitlStatus: "not_required",
        actionJson: JSON.stringify({ method: "federation.requestApproval", actionType }),
        timestamp: Date.now(),
        federationJson: JSON.stringify({
          peer_id: ownerPeerId,
          action_type: actionType,
          decision: verdict === "denied" ? "rejected" : verdict,
        }),
      });
      return { approved, outcome: verdict === "no_answer" ? "no_answer" : "answered" };
    },
    // Answerer-side GDPR purge (Slice 4, spec D11): the LOCAL operator approves before anything is deleted.
    "federation.purge": async (p) => purgeForPeer(ctx, asRecord(p)),
    // Asker-side: re-forward an existing signed share to a peer (Slice 8d, I27 second chokepoint); the
    // owner's share.publish approval is mandatory and fail-closed (forwardShare handles it). Local-only entrypoint — federation.shareForward is FORBIDDEN_OVER_LAN (I5, mirrors federation.ask).
    "federation.shareForward": async (p, ctx) => {
      if (ctx.forwardShareDeps === undefined || ctx.resolvePeerPubkey === undefined) {
        throw new FederationRpcError(
          -32603,
          "ERR_SHARE_FORWARD_UNAVAILABLE: federation forwarding not configured",
        );
      }
      const rec = asRecord(p);
      const contentHash = requireString(rec, "contentHash");
      const recipientLabel = requireString(rec, "recipient");
      const recipientPubkey = ctx.resolvePeerPubkey(recipientLabel);
      if (recipientPubkey === undefined) {
        throw new FederationRpcError(
          -32602,
          `ERR_UNKNOWN_RECIPIENT: ${recipientLabel} is not a paired gateway`,
        );
      }
      const out = await forwardShare(
        { contentHash, recipientPubkey, recipientLabel },
        ctx.forwardShareDeps,
      );
      if (out.status === "unknown_share") {
        throw new FederationRpcError(
          -32602,
          `ERR_UNKNOWN_SHARE: no share ${contentHash} is stored on this machine`,
        );
      }
      return out;
    },
    // Answerer-side: accept an inbound forwarded share and store it INERT (Slice 8d, spec §9.4).
    // The inner body+sig must verify (reject otherwise — never persist a forged body); no HITL needed.
    // SECURITY (I17/R1): `peerId` (the sender identity) is forced by the LAN transport and is NOT
    // trusted for content — the origin sig + hop chain are authoritative for provenance.
    "federation.shareReceive": async (p, ctx) => {
      if (ctx.receiveShareDeps === undefined) {
        throw new FederationRpcError(
          -32603,
          "ERR_SHARE_RECEIVE_UNAVAILABLE: federation receive not configured",
        );
      }
      const rec = asRecord(p);
      return receiveForwardedShare(rec["share"], ctx.receiveShareDeps);
    },
  } satisfies Record<FederationMethod, RpcMethodHandler<FederationRpcContext>>);
}
