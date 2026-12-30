// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-jit-session.ts
// What the two sources of a temporary AWS credential share (invariant I68): how long it must last.
// It reads no secret and starts nothing.
import { IAC_EXIT_WAIT_MS, iacEscalationGraceMs } from "../../connector-writes/iac-limits.ts";

/** One child's need. */
export interface IacAwsCall {
  readonly toolId: string;
  readonly budgetMs: number;
  readonly region?: string;
}

/** The AWS variables of one child, and what to do with the credential once the child is gone. */
export interface IacAwsCredential {
  readonly env: Record<string, string>;
  /** Never throws and never waits. Safe to call more than once. */
  readonly release: () => void;
}

export const nothingToRelease = (): void => undefined;

/** STS's own minimum, and the most a session made from another role's session can last. */
const MIN_SESSION_S = 900;
export const MAX_SESSION_S = 3600;
const SESSION_SLACK_MS = 120_000;

/** The tool's budget, its forced stop and its exit. */
export function longestRunMs(call: IacAwsCall): number {
  return call.budgetMs + iacEscalationGraceMs(call.toolId) + IAC_EXIT_WAIT_MS;
}

/** Long enough that a run never outlives its credential. */
export function sessionSecondsFor(call: IacAwsCall): number {
  return Math.max(MIN_SESSION_S, Math.ceil((longestRunMs(call) + SESSION_SLACK_MS) / 1000));
}
