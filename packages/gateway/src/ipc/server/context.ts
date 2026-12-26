import type { AgentInvokeHandler } from "../agent-invoke.ts";
import type { ConsentCoordinatorImpl } from "../consent.ts";
import type { StreamRegistry } from "../engine-ask-stream.ts";
import type { WorkflowRunHandler } from "../workflow-invoke.ts";
import type { ClientKind } from "./client-kind.ts";
import type { CreateIpcServerOptions } from "./options.ts";
import type { RunningRequests } from "./running-requests.ts";

export interface ServerCtx {
  readonly options: CreateIpcServerOptions;
  readonly consentImpl: ConsentCoordinatorImpl;
  readonly startedAtMs: number;
  readonly streamRegistry: StreamRegistry;
  broadcastNotification(method: string, params: Record<string, unknown>): void;
  getAgentInvokeHandler(): AgentInvokeHandler | undefined;
  getWorkflowRunHandler(): WorkflowRunHandler | undefined;
  getClientKind(clientId: string): ClientKind;
  /**
   * Sends one notification to the one connection `clientId`; false when it is gone. Optional so a
   * test context that never sends one need not fake it.
   */
  notifyClient?(clientId: string, method: string, params: Record<string, unknown>): boolean;
  /**
   * Sends one notification to every connection that declared `kind`; returns how many got it.
   * Optional so a test context that never sends one need not fake it.
   */
  notifyClientsOfKind?(kind: ClientKind, method: string, params: Record<string, unknown>): number;
  /** Open connections that declared `kind`. Optional for test contexts, as above. */
  countClientsOfKind?(kind: ClientKind): number;
  /** The requests being answered now (`gateway.restartCheck`). Optional for test contexts. */
  readonly runningRequests?: RunningRequests;
}

export const connectorRpcSkipped: unique symbol = Symbol("connectorRpcSkipped");
export const peopleRpcSkipped: unique symbol = Symbol("peopleRpcSkipped");
export const sessionRpcSkipped: unique symbol = Symbol("sessionRpcSkipped");
export const automationRpcSkipped: unique symbol = Symbol("automationRpcSkipped");
export const registryRpcSkipped: unique symbol = Symbol("registryRpcSkipped");
export const packRpcSkipped: unique symbol = Symbol("packRpcSkipped");
export const trustRpcSkipped: unique symbol = Symbol("trustRpcSkipped");
export const phase4RpcSkipped: unique symbol = Symbol("phase4RpcSkipped");
export const diagnosticsRpcSkipped: unique symbol = Symbol("diagnosticsRpcSkipped");
export const metricsRpcSkipped: unique symbol = Symbol("metricsRpcSkipped");
export const preflightRpcSkipped: unique symbol = Symbol("preflightRpcSkipped");
export const deploymentRpcSkipped: unique symbol = Symbol("deployment-rpc-skipped");
