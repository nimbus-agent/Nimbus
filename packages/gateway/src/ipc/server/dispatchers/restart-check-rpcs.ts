/** Wires `gateway.restartCheck` to what this server and its options know. */
import { workflowRunLock } from "../../../automation/workflow-run-lock.ts";
import { cuActionConsent, cuEnvelopeConsent } from "../../../computer-use/cu-consent-broker.ts";
import { execConsent } from "../../../exec/exec-consent-broker.ts";
import { federationConsent } from "../../../federation/consent-broker.ts";
import { preflightConsent } from "../../../federation/preflight-consent-broker.ts";
import { scheduleConsent } from "../../../federation/schedule-consent-broker.ts";
import { isRootLoaded } from "../../../index/loaded-roots.ts";
import { shareConsent } from "../../../share/share-consent-broker.ts";
import { toolgenConsent, toolgenSaveConsent } from "../../../toolgen/toolgen-consent-broker.ts";
import { runningJobCount } from "../../_lib/long-running.ts";
import { activePullCount } from "../../llm-rpc.ts";
import { handleRestartCheck } from "../../restart-check-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";

/** Every place an approval can wait for this owner besides the executor's own prompts. */
const APPROVAL_BROKERS: readonly { pendingIds(): readonly string[] }[] = [
  cuActionConsent,
  cuEnvelopeConsent,
  execConsent,
  federationConsent,
  preflightConsent,
  scheduleConsent,
  shareConsent,
  toolgenConsent,
  toolgenSaveConsent,
];

export function tryDispatchRestartCheckRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  if (method !== "gateway.restartCheck") return Promise.resolve(phase4RpcSkipped);
  // `Promise.try`: a refusal is a rejection, as from every other dispatcher.
  return Promise.try(handleRestartCheck, params, {
    callerKind: ctx.getClientKind(clientId),
    isRootLoaded: (path) => isRootLoaded(ctx.options.syncScheduler, path),
    pendingApprovals: () =>
      APPROVAL_BROKERS.reduce((n, b) => n + b.pendingIds().length, ctx.consentImpl.pendingCount()),
    runningTasks: [
      () => ctx.runningRequests?.longRunning(clientId) ?? 0,
      () => ctx.streamRegistry.askCount(),
      () => workflowRunLock.heldCount(),
      () => (ctx.options.fleetRpcCtx?.scheduler?.isRunning() === true ? 1 : 0),
      runningJobCount,
      activePullCount,
    ],
    desktopApp: () => (ctx.countClientsOfKind?.("ui") ?? 0) > 0,
  });
}
