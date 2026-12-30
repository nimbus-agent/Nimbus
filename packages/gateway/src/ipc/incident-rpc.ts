import { asRecord } from "../util/json-object.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isOwnerReadKind, isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import { proposalsMode } from "./incident-proposals-params.ts";
import {
  callerClient,
  parseProposalId,
  parseRunbookName,
  parseStep,
  remediationCall,
  remediationOf,
  runbookCall,
  runbooksOf,
} from "./incident-rpc/actions.ts";
import { causeSet } from "./incident-rpc/cause.ts";
import {
  type IncidentRpcCaller,
  type IncidentRpcCtx,
  IncidentRpcError,
  parseId,
  requireKeys,
} from "./incident-rpc/context.ts";
import { list } from "./incident-rpc/list.ts";
import { assemble, get, investigate, timeline } from "./incident-rpc/record.ts";
import { causes, debt, findings } from "./incident-rpc/scans.ts";
import { refuseThreat } from "./incident-rpc/threat.ts";
import { undoOrLatest } from "./incident-undo.ts";
import type { ClientKind } from "./server/client-kind.ts";

export {
  INCIDENT_LIST_DEFAULT,
  INCIDENT_LIST_MAX,
  type IncidentRpcCaller,
  type IncidentRpcCtx,
  IncidentRpcError,
  type IncidentSummary,
  readServiceConfigs,
  summaryOf,
} from "./incident-rpc/context.ts";
export { FINDINGS_LIST_DEFAULT, FINDINGS_LIST_MAX } from "./incident-rpc/scans.ts";
export { refuseThreat } from "./incident-rpc/threat.ts";

/** The methods that answer for the record of a security threat (I75); all others are about outages. */
const KNOWS_THREATS: ReadonlySet<string> = new Set([
  "incident.list",
  "incident.get",
  "incident.assemble",
]);

/** The owner-WRITE check: `cli` and `ui` only; `editor` is refused on purpose (I63). */
export function requireOwnerKind(kind: ClientKind): void {
  if (!isOwnerWriteKind(kind)) {
    throw new IncidentRpcError(
      -32000,
      "ERR_INCIDENT_FORBIDDEN_CLIENT: incident records are served only to the owner's own surfaces (the CLI and the desktop), on a connection that declared its kind",
    );
  }
}

/** The owner-READ check: `cli`, `ui` and `editor` (I63). */
export function requireOwnerReadKind(kind: ClientKind): void {
  if (isOwnerReadKind(kind)) return;
  throw new IncidentRpcError(
    -32000,
    "ERR_INCIDENT_FORBIDDEN_CLIENT: incident records are served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind",
  );
}

/**
 * `incident.*` (Phase 10 IC3): the incident records the engine assembled from the local index.
 *
 *   incident.list { open?, service?, source?, limit? } -> { status, records, sources }
 *   incident.get { id }                                -> { record, reason? }
 *   incident.assemble { id }                           -> { outcome, record }
 *   incident.timeline { id, version? }                 -> { recordId, version, currentVersion, events, notes }   (IC4)
 *   incident.investigate { id }                        -> { investigation, markdown }                            (IC9a)
 *   incident.proposals { id, revive?, store? }         -> { recordId, version, advisory, proposals, unavailable, derived? }
 *   incident.remediate { id, proposalId }              -> { proposalId, actionId, status, reason?, nonHuman, undoable }  (IC5a)
 *   incident.dryRun { id, proposalId }                 -> { proposalId, toolId, before, prediction, label }  (Phase 17 dry run)
 *   incident.causes { sinceDays? }                     -> CauseReport   (how often the listed order was right; counts only)
 *   incident.causeSet { id, version, cause }           -> { recordId, mark }   (the owner's own mark; `cause`: { deploymentId }, "none" or "unsure")
 *   incident.undo { actionId? }                        -> { actionId, status, reason?, nonHuman }  (IC5a; no actionId: the latest undoable one, V106)
 *   incident.advisory {}                               -> { advisory }  (IC5a)
 *   incident.advisorySet { on }                        -> { advisory }  (IC5a)
 *   incident.debt { since?, untouched?, minIncidents?, limit? } -> DebtResult   (IC7b; runs `git log` under debt/, never from incident/)
 *   incident.findings { all?, limit? }                -> { findings }   (IC8; the radar's and the anomaly baseline's findings, read only)
 *   incident.runbooks { id, runbook? }                 -> { recordId, version, advisory, runbooks, errors }   (IC6)
 *   incident.runbookRun { id, runbook, step }          -> { runbook, step, kind, actionId, status, reason?, nonHuman, result? }   (IC6)
 *   incident.runbookDone { id, runbook, step }         -> { runbook, step, status: "done" }   (IC6)
 *
 * `incident.get` also answers a live `cascade` (IC4: where this record stands among the open records of the
 * same 30-minute window) and `incident.list { cascade: true }` also answers the open `groups`; both are derived
 * at call time from the open records and the declared `depends_on`, never stored.
 *
 * The three IC6 methods list, run and mark the steps of the owner's own runbooks (`<configDir>/runbooks/*.toml`);
 * `runbookRun` runs ONE step through the same human-only executor as `remediate`, on THIS connection, so they are
 * never renderer-callable either.
 *
 * ALL check the DECLARED kind first, before any query: a record holds capped titles of items from several
 * services, and the kind is the connection's (`ctx.getClientKind`), never a param. The eight reads (`list`, `get`,
 * `timeline`, `debt`, `findings`, `runbooks`, `advisory`, `proposals`) serve `cli`, `ui` and `editor`
 * (`requireOwnerReadKind`); the rest serve `cli` and `ui` only (`requireOwnerKind`, I63). The whole namespace is
 * LAN-forbidden (I5). The renderer (I7) may call exactly five reads: `list`, `get`, `timeline` (IC10a),
 * `proposals` and `findings` (IC10b); `assemble` never. Of the five IC5a methods (`proposals`, `remediate`,
 * `undo`, `advisory`, `advisorySet`), four can START an action or flip the advisory switch and are never
 * renderer-callable (the renderer can already answer a consent prompt); `proposals` is the read: from `ui` it stores new
 * proposals but revives none (only the owner's terminal listing does), and `editor` and `store: false` store nothing.
 * `remediate` and `undo` run the stored proposal through the LOCAL owner execute() on THIS connection
 * (`caller.clientId`), human answers only; advisory mode refuses them first.
 */
export async function dispatchIncidentRpc(
  method: string,
  params: unknown,
  ctx: IncidentRpcCtx,
  caller: IncidentRpcCaller,
): Promise<RpcMissOrHit> {
  // A read (I63): the kind check first, then the handler. `editor` is served these; never a write.
  const read = (run: (raw: unknown) => unknown) => (raw: unknown) => {
    requireOwnerReadKind(caller.kind);
    return run(raw);
  };
  if (method.startsWith("incident.") && !KNOWS_THREATS.has(method)) {
    refuseThreat(ctx.db, asRecord(params)?.["id"], caller.kind);
  }
  return dispatchByMethod<IncidentRpcCtx, unknown>(method, params, ctx, {
    "incident.list": read((raw) => list(ctx, raw, caller.kind)),
    "incident.get": read((raw) => get(ctx, raw, caller.kind)),
    "incident.timeline": read((raw) => timeline(ctx, raw)),
    "incident.investigate": async (raw) => {
      requireOwnerKind(caller.kind);
      return investigate(ctx, raw);
    },
    "incident.debt": read((raw) => debt(ctx, raw)),
    "incident.findings": read((raw) => findings(ctx, raw)),
    "incident.assemble": async (raw) => {
      requireOwnerKind(caller.kind);
      return assemble(ctx, raw, caller.kind);
    },
    "incident.proposals": async (raw) => {
      requireOwnerReadKind(caller.kind);
      const p = requireKeys("incident.proposals", raw, ["id", "revive", "store"]);
      const id = parseId("incident.proposals", p);
      const mode = proposalsMode(p, caller.kind); // revive and store; an editor never stores
      if (typeof mode === "string") throw new IncidentRpcError(-32602, mode);
      const { revive, store } = mode;
      return remediationCall(() =>
        store ? remediationOf(ctx).proposals(id, { revive }) : remediationOf(ctx).preview(id),
      );
    },
    "incident.remediate": async (raw) => {
      requireOwnerKind(caller.kind);
      const p = requireKeys("incident.remediate", raw, ["id", "proposalId"]);
      const id = parseId("incident.remediate", p);
      const proposalId = parseProposalId("incident.remediate", p);
      const clientId = callerClient("incident.remediate", caller);
      return remediationCall(() => remediationOf(ctx).remediate({ ref: id, proposalId, clientId }));
    },
    "incident.dryRun": async (raw) => {
      requireOwnerKind(caller.kind);
      const p = requireKeys("incident.dryRun", raw, ["id", "proposalId"]);
      const id = parseId("incident.dryRun", p);
      const proposalId = parseProposalId("incident.dryRun", p);
      const clientId = callerClient("incident.dryRun", caller);
      return remediationCall(() => remediationOf(ctx).dryRun({ ref: id, proposalId, clientId }));
    },
    "incident.undo": async (raw) => {
      requireOwnerKind(caller.kind);
      const p = requireKeys("incident.undo", raw, ["actionId"]);
      const actionId = p["actionId"];
      const clientId = callerClient("incident.undo", caller);
      return remediationCall(() => undoOrLatest(remediationOf(ctx), ctx.db, actionId, clientId));
    },
    "incident.runbooks": async (raw) => {
      requireOwnerReadKind(caller.kind);
      const p = requireKeys("incident.runbooks", raw, ["id", "runbook"]);
      const id = parseId("incident.runbooks", p);
      const only =
        p["runbook"] === undefined ? undefined : parseRunbookName("incident.runbooks", p);
      return await runbookCall(() => runbooksOf(ctx).list(id, only));
    },
    "incident.runbookRun": async (raw) => {
      requireOwnerKind(caller.kind);
      const p = requireKeys("incident.runbookRun", raw, ["id", "runbook", "step"]);
      const id = parseId("incident.runbookRun", p);
      const runbook = parseRunbookName("incident.runbookRun", p);
      const step = parseStep("incident.runbookRun", p);
      const clientId = callerClient("incident.runbookRun", caller);
      return await runbookCall(() => runbooksOf(ctx).run({ ref: id, runbook, step, clientId }));
    },
    "incident.runbookDone": async (raw) => {
      requireOwnerKind(caller.kind);
      const p = requireKeys("incident.runbookDone", raw, ["id", "runbook", "step"]);
      const id = parseId("incident.runbookDone", p);
      const runbook = parseRunbookName("incident.runbookDone", p);
      const step = parseStep("incident.runbookDone", p);
      return await runbookCall(() => runbooksOf(ctx).done({ ref: id, runbook, step }));
    },
    "incident.causes": async (raw) => {
      requireOwnerKind(caller.kind);
      return causes(ctx, raw);
    },
    "incident.causeSet": (raw) => {
      requireOwnerKind(caller.kind);
      return causeSet(ctx, raw);
    },
    "incident.advisory": read((raw) => {
      requireKeys("incident.advisory", raw, []);
      return { advisory: remediationOf(ctx).advisory() };
    }),
    "incident.advisorySet": (raw) => {
      requireOwnerKind(caller.kind);
      const p = requireKeys("incident.advisorySet", raw, ["on"]);
      if (typeof p["on"] !== "boolean") {
        throw new IncidentRpcError(-32602, "incident.advisorySet: on must be a boolean");
      }
      return { advisory: remediationOf(ctx).setAdvisory(p["on"]) };
    },
  });
}
