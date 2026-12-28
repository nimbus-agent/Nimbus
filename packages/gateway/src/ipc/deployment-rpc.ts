import type { Database } from "bun:sqlite";
import { AnnotateError, type AnnotateOptions, annotateDeployment } from "../deployment/annotate.ts";
import type { DeploymentAnnotateInput, DeploymentAnnotateResult } from "../deployment/types.ts";

export class DeploymentRpcError extends Error {
  readonly rpcCode: number;
  readonly field: string | undefined;
  constructor(rpcCode: number, message: string, field?: string) {
    super(message);
    this.name = "DeploymentRpcError";
    this.rpcCode = rpcCode;
    this.field = field;
  }
}

export interface DeploymentRpcContext {
  readonly db: Database;
  readonly nowMs?: () => number;
  readonly deployEnvironmentsFor?: AnnotateOptions["deployEnvironmentsFor"];
  /**
   * Graphs the annotated deployment (Phase 10 IC2): `annotateDeployment` never reaches the graph populator,
   * so without this no `deployment` entity exists until `nimbus index regraph`. Called with the stored item
   * id after the annotate transaction has committed; a throw is swallowed, because the annotation is the CI
   * caller's contract and the response must not change if the graph write fails.
   */
  readonly graphDeployment?: (itemId: string) => void;
}

function requireParams(params: unknown): DeploymentAnnotateInput {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new DeploymentRpcError(-32602, "deployment.annotate requires a JSON-object body");
  }
  return params as DeploymentAnnotateInput;
}

type DeploymentRpcOutcome = { kind: "miss" } | { kind: "hit"; value: DeploymentAnnotateResult };

function annotateDeploymentRpc(
  method: string,
  params: unknown,
  ctx: DeploymentRpcContext,
): DeploymentRpcOutcome {
  if (method !== "deployment.annotate") return { kind: "miss" };
  const input = requireParams(params);
  const nowMs = (ctx.nowMs ?? (() => Date.now()))();
  try {
    const opts: AnnotateOptions =
      ctx.deployEnvironmentsFor === undefined
        ? {}
        : { deployEnvironmentsFor: ctx.deployEnvironmentsFor };
    const value = annotateDeployment(ctx.db, input, nowMs, opts);
    try {
      ctx.graphDeployment?.(`deployment:${value.external_id}`);
    } catch {
      // Fails soft by design; `nimbus index regraph` repairs a missed entity.
    }
    return { kind: "hit", value };
  } catch (e) {
    if (e instanceof AnnotateError) {
      throw new DeploymentRpcError(-32602, `${e.field}: ${e.message}`, e.field);
    }
    throw e;
  }
}

export function dispatchDeploymentRpc(
  method: string,
  params: unknown,
  ctx: DeploymentRpcContext,
): Promise<DeploymentRpcOutcome> {
  // The work is synchronous (bun:sqlite), but callers await this as an RPC dispatcher:
  // `Promise.try` keeps that contract, so a `DeploymentRpcError` still arrives as a rejection.
  return Promise.try(() => annotateDeploymentRpc(method, params, ctx));
}
