// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-jit-session.ts
// What the two sources of a temporary AWS credential share (invariant I68): how long it must last, and the variables the
// child gets. It reads no secret and starts nothing.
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

/** Printable ASCII, no space: what a credential may hold, and nothing that could end a variable early. */
export const isVisible = (v: unknown): v is string =>
  typeof v === "string" && /^[\x21-\x7e]+$/.test(v);

export function childAwsEnv(
  platform: NodeJS.Platform,
  region: string,
  key: { readonly id: string; readonly secret: string; readonly token?: string | undefined },
): Record<string, string> {
  const nowhere = platform === "win32" ? "NUL" : "/dev/null";
  return {
    AWS_ACCESS_KEY_ID: key.id,
    AWS_SECRET_ACCESS_KEY: key.secret,
    ...(key.token === undefined ? {} : { AWS_SESSION_TOKEN: key.token }),
    AWS_REGION: region,
    AWS_DEFAULT_REGION: region,
    // An SDK in the child does not go looking for another credential.
    AWS_CONFIG_FILE: nowhere,
    AWS_SHARED_CREDENTIALS_FILE: nowhere,
    AWS_EC2_METADATA_DISABLED: "true",
  };
}
