import type {
  AgentDoor,
  DefinitionVerification,
  UserMcpCallBinding,
  UserMcpCallFactsOutcome,
} from "../connectors/connector-writes/agent-door-runtime.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import {
  beforeReaderMissing,
  prepareToolMissing,
  type ServerToolListing,
} from "../connectors/connector-writes/listed-support.ts";
import type { TribalKbConfig } from "../connectors/connector-writes/model-write-refusals.ts";
import { rowNamedByToolId } from "../connectors/connector-writes/preview.ts";
import type {
  ConnectorWriteRow,
  PreviewCredentialResolver,
} from "../connectors/connector-writes/types.ts";
import { userMcpActionParts } from "../connectors/user-mcp-store.ts";
import type { EgressSink } from "../egress/egress-ledger.ts";
import { classifyDoorRejection } from "../engine/door-rejection.ts";
import type { ExecuteOptions, ExecutorPolicyDep } from "../engine/executor.ts";
import { escapeUnverifiedLine } from "../engine/proposer-block.ts";
import { buildAgentWriteExecutor } from "../engine/run-ask.ts";
import { serviceOf } from "../engine/service-of.ts";
import type {
  AgentProposer,
  AuditSink,
  ConnectorDispatcher,
  PlannedAction,
  UserMcpCallFacts,
} from "../engine/types.ts";
import { describeActions } from "../mcp-sink/capture-describe.ts";
import {
  acceptCapture,
  type CaptureCaller,
  type CaptureGateDeps,
  captureMine,
  captureStateFor,
  captureStatus,
  getCapture,
  listCaptures,
  purgeCapture,
  rejectCapture,
  revokeCapture,
  submitCapture,
} from "../mcp-sink/capture-gate.ts";
import type { CaptureAttemptLimiter } from "../mcp-sink/capture-rate-limit.ts";
import {
  type ActDeps,
  type ActExecuteOutcome,
  type ActionBasis,
  type ActionProvenance,
  type ActionRejectCode,
  CaptureError,
} from "../mcp-sink/capture-types.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import {
  type ActRoute,
  actRoute,
  connectorAnswer,
  refreshCredentialOrReject,
} from "./capture-act-steps.ts";
import { type ConsentCoordinator, humanOnlyConsent, vetoingConsent } from "./consent.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

/**
 * `capture.*` (MCP-facing) and `captures.*` (owner-facing) — invariant I28. LAN-forbidden by
 * namespace (I5), no HTTP route; only `captures.list`/`captures.get` are on the Tauri allowlist
 * (I7), for the read-only desktop Captures page. The caller's kind comes
 * from the CONNECTION (`ServerCtx.getClientKind`), never from params.
 */
export interface CaptureRpcCtx {
  readonly gate: CaptureGateDeps;
  /** Absent → the act door cannot execute: an action accept refuses ERR_CAPTURE_DISABLED. */
  readonly act?: CaptureActWiring;
  /**
   * `capture.describe` (AD3a-2b): the describer (`createAgentDoor(...).describe`) and the limiter
   * that bounds describe attempts on a window of their own. Absent → the method refuses
   * ERR_CAPTURE_DISABLED. Built once in platform/assemble/capture-door-boot.ts.
   */
  readonly describe?: {
    readonly limiter: CaptureAttemptLimiter;
    readonly actions: AgentDoor["describe"];
  };
}

/**
 * What the act door executes WITH (spec § 3): the dispatcher runAsk and ChatOps use, the real egress
 * sink (I29) and the policy overlay (I22). Built once in platform/assemble/capture-door-boot.ts; the
 * executor itself is built per accept, around the ACCEPTING session's consent channel.
 */
export interface CaptureActWiring {
  readonly dispatcher: ConnectorDispatcher;
  readonly egressSink: EgressSink;
  readonly audit: AuditSink;
  readonly policyHitl: ExecutorPolicyDep;
  /** Which credential a write would use, for the typed preview's `Credential:` line (as runAsk). */
  readonly previewCredentialFor?: PreviewCredentialResolver;
  /** Test seam: the rows the typed preview and the before-state are built from. Production: the write table. */
  readonly beforeStateRows?: readonly ConnectorWriteRow[];
  /**
   * The tribal KB destinations the before-state guards read (REQUIRED: an absent config would let
   * the KB-child guards pass). The same accessor the model door gets.
   */
  readonly getTribalKbConfig: () => TribalKbConfig | undefined;
  /**
   * The agent door's runtime half (AD3a-2a, invariant I58): an `approved` proposal is re-checked
   * after the owner's answer, and a row's before-state reader and prepare tool are checked against
   * the live listing. Absent, every proposal is refused (fail closed).
   */
  readonly agentDoor?: AgentDoorActWiring;
}

/** What `buildActDeps` needs from the agent door's runtime (`createAgentDoor`, bound to the mesh). */
export interface AgentDoorActWiring {
  /** One first-party server's raw listing, or `undefined` when it cannot be listed now. */
  readonly listServerTools: (service: string) => Promise<ServerToolListing | undefined>;
  /** The door's definition check (`createAgentDoor(...).verifyDefinition`); marks a suspension itself. */
  readonly verifyDefinition: (
    actionType: string,
    proposedAt?: number,
    shown?: UserMcpCallBinding,
  ) => Promise<DefinitionVerification>;
  /**
   * The facts the owner's prompt shows for a user-MCP call (AD5a, D-6; `createAgentDoor(...).
   * userMcpCallFacts`). For an `approved` basis it lists the server once and runs the definition check on
   * that listing, so a failed check is a refusal before any prompt. Absent (a test wiring), every
   * user-MCP proposal is refused (no facts).
   */
  readonly userMcpCallFacts?: (
    actionType: string,
    basis: ActionBasis,
    proposedAt: number,
  ) => Promise<UserMcpCallFactsOutcome>;
}

/**
 * The write rows the act door previews and runs from: the wiring's rows (a test seam) or the write
 * table. The one place outside `run-ask.ts` that names that seam, so its reach stays pinned.
 */
export function actWriteRows(w: CaptureActWiring | undefined): readonly ConnectorWriteRow[] {
  return w?.beforeStateRows ?? CONNECTOR_WRITE_ROWS;
}

/** The stored row's provenance as the executor's gateway-set proposer (all of it UNVERIFIED). */
function agentProposerOf(p: ActionProvenance): AgentProposer {
  return {
    door: "agent",
    captureId: p.captureId,
    label: p.clientLabel,
    labelSource: p.labelSource,
    summary: p.summary,
    createdAt: p.createdAt,
    expiresAt: p.expiresAt,
  };
}

/** The wire code for a veto: the closed set has one code for "the tool's approval no longer holds". */
const VETO_CODE: ActionRejectCode = "ERR_AGENT_TOOL_SUSPENDED";

/**
 * What the live listing says about a row's support tools, as the model door computes it: the
 * row's `before` reader (first or `also` tool) and its bound prepare tool. A row with neither
 * needs no listing. A listing that cannot be had counts as "unlisted" for whatever the row needs
 * (fail closed: a Wave 4 write is then refused before any prompt, a lower wave shows
 * `before: unavailable`, a bound write is refused).
 */
async function executeOptionsFor(
  door: AgentDoorActWiring | undefined,
  row: ConnectorWriteRow | undefined,
): Promise<ExecuteOptions | undefined> {
  if (door === undefined || row === undefined) return undefined;
  if (row.before === undefined && row.bound === undefined) return undefined;
  const service = serviceOf(row.actionType);
  const listing = await door.listServerTools(service).catch(() => undefined);
  const beforeReaderUnlisted =
    row.before !== undefined &&
    (listing === undefined || beforeReaderMissing(row, service, listing));
  const prepareToolUnlisted =
    row.bound !== undefined && (listing === undefined || prepareToolMissing(row, service, listing));
  if (!beforeReaderUnlisted && !prepareToolUnlisted) return undefined;
  return {
    ...(beforeReaderUnlisted ? { beforeReaderUnlisted: true } : {}),
    ...(prepareToolUnlisted ? { prepareToolUnlisted: true } : {}),
  };
}

/** The row as the executor sees it: the same tool in the wiring's rows (a test seam), else the row. */
function rowNamed(
  row: ConnectorWriteRow | undefined,
  w: CaptureActWiring,
): ConnectorWriteRow | undefined {
  return row === undefined ? undefined : rowNamedByToolId(row.toolId, actWriteRows(w));
}

/** The fixed text when a user-MCP call's facts could not be read (the check threw). */
const USER_MCP_FACTS_UNCHECKED = "its definition could not be checked now";

/** The fixed owner-side text of an `approved` proposal run without the door's runtime wired. */
const NO_DOOR_RUNTIME_REASON = "the agent door is not available; nothing was run";

/**
 * The act door's executor seam (I28 + I2/I29/I22/I42): one fresh door executor per accept
 * (`buildAgentWriteExecutor`, static D39(e)), bound to the ACCEPTING session's consent channel,
 * with NO delegate (the local owner answers) and the proposal run as an `origin: "agent"` action.
 *
 * AD3a-2a: the tool is routed by `agentDoorRow` (every write row, not the 47-type table), so a
 * Wave 4 or bound row reaches the SAME executor with its typed confirmation, before-state and
 * prepare step. What may reach this function is decided by the gate's verdict at submit and
 * approval, never by routing. Every proposal runs on a consent channel that re-checks the
 * tool's definition after the owner's answer (`vetoingConsent`); a proposal with no `approved` basis
 * is rejected before anything is built (AD3b: there is no other basis).
 */
export function buildActDeps(
  w: CaptureActWiring,
  coordinator: ConsentCoordinator,
  clientId: string,
  opts: { readonly humanOnly?: { readonly onNonHuman: () => void } } = {},
): ActDeps {
  // The flag and the wrapper it vouches for come from this ONE place: asked for humanOnly, the
  // consent channel is wrapped here (inside the vetoing wrapper below) and the flag is set, so no
  // caller can claim "a person answered" over a channel that takes any answer.
  const humanChannel =
    opts.humanOnly === undefined
      ? coordinator
      : humanOnlyConsent(coordinator, opts.humanOnly.onNonHuman);
  return {
    ...(opts.humanOnly === undefined ? {} : { humanOnly: true }),
    async execute(actionType, input, provenance) {
      // 1. Routing: the tool is ALWAYS gateway-chosen, never the proposer's (spec § 6.3).
      const route = actRoute(actionType);
      // 2. The door runtime: a proposal with no `approved` basis, or no runtime, is refused.
      const door = w.agentDoor;
      if (provenance.basis !== "approved" || door === undefined) {
        return { status: "rejected", reason: NO_DOOR_RUNTIME_REASON };
      }
      // 3. The credential instance the prompt will name.
      const unverified = await refreshCredentialOrReject(w.previewCredentialFor, actionType);
      if (unverified !== undefined) return unverified;
      // 4. A user-MCP call's facts: one listing and the definition check, before any prompt.
      const call = await userMcpCallFor(door, actionType, {
        ...provenance,
        basis: provenance.basis,
      });
      if (call.rejected !== undefined) return call.rejected;
      const userMcpCall = call.facts;
      // 5. The row's support tools, as the live listing shows them.
      const row = rowNamed(route.row, w);
      const options = await executeOptionsFor(door, row);
      // 6. The veto channel: the owner's approval is re-checked AFTER the answer (`veto` records why).
      const veto: DoorVeto = {};
      const shown = shownBindingOf(userMcpCall);
      const channel =
        door !== undefined
          ? vetoingConsent(
              humanChannel,
              vetoCheckOf(door, actionType, provenance, shown, veto),
              (reason) => {
                veto.reason = reason;
              },
            )
          : humanChannel;
      // 7. Phase 28 AD1: the SAME door maker as the model door (no delegate, no standing rule, the
      // before-state runner), so the executor's own prompt (the typed preview with the target's
      // current state) is what the owner sees. The LOCAL owner who ran `captures accept` answers.
      // The action's `origin` and `proposer` are set here, by the gateway, from the stored row;
      // the tool is the routing table's, never the proposer's (I3).
      const executor = buildAgentWriteExecutor({
        clientId,
        consentCoordinator: channel,
        ...doorExecutorWiring(w),
      });
      const action = doorActionOf(actionType, route, input, provenance, userMcpCall);
      const out = await executeWithOptions(executor, action, options);
      // 8. The outcome: a veto overrules the executor's answer, with its own reason and code.
      return doorOutcomeOf(out, veto, row);
    },
  };
}

type UserMcpCallPhase =
  | { readonly rejected: ActExecuteOutcome; readonly facts?: undefined }
  | { readonly rejected?: undefined; readonly facts?: UserMcpCallFacts };

/**
 * AD5a: a user-MCP call carries the facts the prompt shows (third-party code, the server, the
 * sandbox reach, the approval), checked against ONE listing here; a failed check is rejected
 * with no prompt. No facts function wired: fail closed. A call with no approval is refused too.
 */
async function userMcpCallFor(
  door: AgentDoorActWiring,
  actionType: string,
  provenance: ActionProvenance & { readonly basis: ActionBasis },
): Promise<UserMcpCallPhase> {
  if (userMcpActionParts(actionType) === undefined) return {};
  const f: UserMcpCallFactsOutcome =
    door.userMcpCallFacts === undefined
      ? { ok: false, detail: USER_MCP_FACTS_UNCHECKED }
      : await door
          .userMcpCallFacts(actionType, provenance.basis, provenance.createdAt)
          .catch((): UserMcpCallFactsOutcome => ({ ok: false, detail: USER_MCP_FACTS_UNCHECKED }));
  if (!f.ok) {
    return {
      rejected: {
        status: "rejected",
        reason: escapeUnverifiedLine(f.detail),
        ...(f.code === undefined ? {} : { code: f.code }),
      },
    };
  }
  // Only a user-MCP call has facts; one with no approval is refused.
  if (f.facts.approval === null) {
    return { rejected: { status: "rejected", reason: USER_MCP_FACTS_UNCHECKED } };
  }
  return { facts: f.facts };
}

/** What the prompt showed, carried to the check after the answer: the registration and the FULL approval hash. */
function shownBindingOf(userMcpCall: UserMcpCallFacts | undefined): UserMcpCallBinding | undefined {
  return userMcpCall?.approval == null
    ? undefined
    : {
        registeredAt: userMcpCall.registeredAt,
        definitionSha256: userMcpCall.approval.definitionSha256,
      };
}

/** Why the owner's answer was overruled after it was given (one record per run, written by the veto). */
interface DoorVeto {
  reason?: string;
  code?: ActionRejectCode | undefined;
}

/** The re-check run after the owner's answer; it writes the veto's code, the channel writes its reason. */
function vetoCheckOf(
  door: AgentDoorActWiring,
  actionType: string,
  provenance: ActionProvenance,
  shown: UserMcpCallBinding | undefined,
  veto: DoorVeto,
): () => Promise<string | undefined> {
  return async () => {
    const v = await door.verifyDefinition(actionType, provenance.createdAt, shown);
    if (v.ok) return undefined;
    // Only the recheck's own suspension code is stored: a tool merely missing from the
    // listing is refused without a mark and without a code (OR-AD-14).
    veto.code = v.code === VETO_CODE ? VETO_CODE : undefined;
    return v.detail;
  };
}

/** What the door executor is built from, beside the consent channel (the same members as the model door). */
function doorExecutorWiring(w: CaptureActWiring) {
  return {
    audit: w.audit,
    dispatcher: w.dispatcher,
    egressSink: w.egressSink,
    policyHitl: w.policyHitl,
    getTribalKbConfig: w.getTribalKbConfig,
    ...(w.previewCredentialFor === undefined
      ? {}
      : { previewCredentialFor: w.previewCredentialFor }),
    ...(w.beforeStateRows === undefined ? {} : { beforeStateRows: w.beforeStateRows }),
  };
}

function doorActionOf(
  actionType: string,
  route: ActRoute,
  input: Readonly<Record<string, unknown>>,
  provenance: ActionProvenance,
  userMcpCall: UserMcpCallFacts | undefined,
): PlannedAction {
  return {
    type: actionType,
    origin: "agent",
    proposer: agentProposerOf(provenance),
    ...(userMcpCall === undefined ? {} : { userMcpCall }),
    payload: { mcpToolId: route.toolId, input },
  };
}

function executeWithOptions(
  executor: ReturnType<typeof buildAgentWriteExecutor>,
  action: PlannedAction,
  options: ExecuteOptions | undefined,
): ReturnType<ReturnType<typeof buildAgentWriteExecutor>["execute"]> {
  return options === undefined ? executor.execute(action) : executor.execute(action, options);
}

/**
 * A veto is the owner's answer overruled: the executor recorded a decline, the capture records
 * why. Escaped HERE, once, so both captures.accept and approvals.approve return a one-line,
 * control-free reason (a guard's text can quote agent-supplied values).
 */
function doorOutcomeOf(
  out: Awaited<ReturnType<typeof executeWithOptions>>,
  veto: DoorVeto,
  row: ConnectorWriteRow | undefined,
): ActExecuteOutcome {
  if (out.status === "ok") return { status: "ok", result: connectorAnswer(out.result) };
  if (veto.reason !== undefined) {
    return {
      status: "rejected",
      reason: escapeUnverifiedLine(veto.reason),
      ...(veto.code === undefined ? {} : { code: veto.code }),
    };
  }
  const code = classifyDoorRejection(row, out.reason);
  return {
    status: "rejected",
    ...(out.reason === undefined ? {} : { reason: escapeUnverifiedLine(out.reason) }),
    ...(code === undefined ? {} : { code }),
  };
}

type Ctx = { readonly gate: CaptureGateDeps; readonly caller: CaptureCaller };

export function idParam(params: unknown): unknown {
  return typeof params === "object" && params !== null
    ? (params as Record<string, unknown>)["id"]
    : undefined;
}

export async function dispatchCaptureRpc(
  method: string,
  params: unknown,
  ctx: CaptureRpcCtx,
  caller: CaptureCaller,
  consent?: ConsentCoordinator,
): Promise<RpcMissOrHit> {
  try {
    return await dispatchByMethod<Ctx, unknown>(
      method,
      params,
      { gate: ctx.gate, caller },
      {
        "capture.status": (_p, c) => captureStatus(c.gate),
        "capture.state": (p, c) => captureStateFor(c.gate, c.caller, idParam(p)),
        "capture.mine": (_p, c) => captureMine(c.gate, c.caller),
        "capture.describe": (p, c) =>
          describeActions(
            {
              capability: () => c.gate.capability(),
              refusals: c.gate.refusals,
              now: () => c.gate.now(),
              ...(ctx.describe === undefined ? {} : { describer: ctx.describe }),
            },
            c.caller,
            p,
          ),
        "capture.submit": (p, c) => submitCapture(c.gate, c.caller, p),
        "captures.list": (p, c) => listCaptures(c.gate, c.caller, p),
        "captures.get": (p, c) => getCapture(c.gate, c.caller, idParam(p)),
        "captures.revoke": (p, c) => revokeCapture(c.gate, c.caller, idParam(p)),
        // Always awaited by dispatchByMethod: an action accept returns a Promise.
        "captures.accept": (p, c) =>
          acceptCapture(
            c.gate,
            c.caller,
            idParam(p),
            ctx.act !== undefined && consent !== undefined
              ? buildActDeps(ctx.act, consent, c.caller.clientId)
              : undefined,
          ),
        "captures.reject": (p, c) => rejectCapture(c.gate, c.caller, idParam(p)),
        "captures.purge": (p, c) => purgeCapture(c.gate, c.caller, idParam(p)),
      },
    );
  } catch (e) {
    return captureErrorToRpc(e);
  }
}

/** A `CaptureError` becomes the JSON-RPC error both capture namespaces answer with; anything else rethrows. */
export function captureErrorToRpc(e: unknown): never {
  if (e instanceof CaptureError) throw new RpcMethodError(-32001, e.message, { code: e.code });
  throw e;
}
