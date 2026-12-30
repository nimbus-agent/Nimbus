/**
 * The only place a {@link SyncRequestFailedError} message is built. `what` is a literal at the call
 * site. Nothing a service or a command answered reaches a message, except an HTTP status and an AWS
 * error code.
 */
import { RateLimitError, SyncRequestFailedError, UnauthenticatedError } from "./types.ts";

/** A failed request as `connectorFetch` and its copies report one. */
export type FailedRequest =
  { readonly kind: "http_error"; readonly status: number } | { readonly kind: "parse_error" };

export function httpFailed(what: string, status: number): SyncRequestFailedError {
  const hint = status === 401 ? ", sign in again" : "";
  return new SyncRequestFailedError(`${what}: HTTP ${String(status)}${hint}`);
}

export function notJson(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: the answer was not JSON`);
}

/** Signed in, but the token's rights do not cover `thing`. */
export function mayNotRead(what: string, thing: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: HTTP 403, the token may not read ${thing}`);
}

/** Valid JSON of another shape, such as a GraphQL or a session error. */
export function unexpectedAnswer(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: the answer had an unexpected shape`);
}

/** A body that could not be used: not JSON at all, or JSON of another shape. */
export function unreadableAnswer(what: string, text: string): SyncRequestFailedError {
  try {
    JSON.parse(text);
  } catch {
    return notJson(what);
  }
  return unexpectedAnswer(what);
}

/** A request that got no answer, where the caller would otherwise end the run as a success. */
export function unreachable(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: the service could not be reached`);
}

export function redirectRefused(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(
    `${what}: the service answered with a redirect, which is not followed`,
  );
}

/** A body over the reader's size limit. */
export function tooLarge(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: the answer was too large`);
}

/** A stored server address that must not be used, for example plain http together with a secret. */
export function addressRefused(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: the stored address cannot be used, sign in again`);
}

/** Address and secret were not read as one pair: nothing was requested. */
export function addressChanged(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: the address was changed while the run began`);
}

export function requestFailed(what: string, failure: FailedRequest): SyncRequestFailedError {
  return failure.kind === "http_error" ? httpFailed(what, failure.status) : notJson(what);
}

/**
 * For a sync made only of parts (one request per app, per repository, per kind): one failed part is
 * that part's warning, but a run in which every attempted part failed has failed.
 */
export function failWhenEveryPartFailed(
  attempted: number,
  failures: readonly SyncRequestFailedError[],
): void {
  const [first] = failures;
  if (first !== undefined && failures.length === attempted) throw first;
}

/**
 * For a round of parts that takes several runs and in which no part could be read: `message` is the
 * first failure's own, and the next run goes on from `resumeCursor`.
 */
export function roundFailed(message: string, resumeCursor: string): SyncRequestFailedError {
  return new SyncRequestFailedError(message, { resumeCursor });
}

/** Only the AWS error code is read from stderr; the rest can name accounts, ARNs and endpoints. */
export function awsCliFailed(what: string, stderr: string | undefined): SyncRequestFailedError {
  const code = /An error occurred \((\w{1,64})\)/.exec(stderr ?? "")?.[1];
  return new SyncRequestFailedError(
    code === undefined ? `${what}: the aws command failed` : `${what}: AWS error ${code}`,
  );
}

export function gcloudFailed(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: the gcloud command failed`);
}

/** A token that could not be made or renewed. */
export function signInFailed(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: could not sign in`);
}

/** Signed in, but with no project to ask about: nothing was requested. */
export function projectMissing(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: no project id is stored, sign in again`);
}

/**
 * What a stored sign-in gives, or a failed run. A dead or rate-limited token keeps its own arm in
 * the scheduler; anything else is a sign-in that failed.
 */
export async function requireSignIn<T>(what: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (err instanceof UnauthenticatedError || err instanceof RateLimitError) throw err;
    throw signInFailed(what);
  }
}

/** {@link requireSignIn} for an access token: an empty one is a failed sign-in too. */
export async function requireAccessToken(
  what: string,
  load: () => Promise<string>,
): Promise<string> {
  const token = await requireSignIn(what, load);
  if (token === "") throw signInFailed(what);
  return token;
}

export function mailFailed(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: the mail server could not be read`);
}

export function startFailed(what: string): SyncRequestFailedError {
  return new SyncRequestFailedError(`${what}: the MCP server did not start`);
}
