/**
 * The single builder for the "gateway is not running" hint text.
 *
 * Every place that tells the operator the gateway is down and how to start it must go through
 * this file — that is what `gateway-not-running-hint.test.ts`'s static scan enforces. Before this
 * existed, ~25 sites each hardcoded "Start with: nimbus start", so a `--demo` user with no gateway
 * running was told to start the REAL gateway (`nimbus start`) rather than the demo one
 * (`nimbus --demo start`), silently reaching for the wrong install.
 *
 * Demo-ness must always come from `CliPlatformPaths.demo === true` (the paths resolver has
 * already validated `NIMBUS_DEMO`), never by reading the env var directly at the call site.
 */

/** The `nimbus … start` invocation to print, given whether the caller is demo-rooted. */
export function gatewayStartCommand(demo: boolean): string {
  return demo ? "nimbus --demo start" : "nimbus start";
}

/** The full "gateway is not running" hint, demo-aware. */
export function gatewayNotRunningMessage(demo: boolean): string {
  return demo
    ? `Gateway is not running (demo root). Start with: ${gatewayStartCommand(true)}`
    : `Gateway is not running. Start with: ${gatewayStartCommand(false)}`;
}

/**
 * Thrown when no gateway is running: there is no `gateway.json`, or nothing listens on the socket it names. A
 * distinct subclass (rather than a bare `Error` matched by message string) lets a caller that needs to
 * distinguish "precondition failed" from "the call itself failed" branch on `instanceof` without a duplicated
 * string literal to drift out of sync between this file and the catch site.
 */
export class GatewayNotRunningError extends Error {
  constructor(opts: { demo?: boolean; noListenerOn?: string; cause?: unknown } = {}) {
    const hint = gatewayNotRunningMessage(opts.demo === true);
    super(
      opts.noListenerOn === undefined
        ? hint
        : `${hint}\n  Nothing is listening on ${opts.noListenerOn}.`,
      opts.cause === undefined ? undefined : { cause: opts.cause },
    );
    this.name = "GatewayNotRunningError";
  }
}

/** No such pipe or socket file, or (Linux, macOS) the file of a gateway that is gone. */
const NO_LISTENER_CODES: ReadonlySet<unknown> = new Set(["ENOENT", "ECONNREFUSED"]);

/** The error to show for a failed connect when it failed because nothing listens there; else undefined. */
export function noListenerError(
  e: unknown,
  socketPath: string,
  demo: boolean,
): GatewayNotRunningError | undefined {
  if (!(e instanceof Error) || !("code" in e) || !NO_LISTENER_CODES.has(e.code)) return undefined;
  return new GatewayNotRunningError({ demo, noListenerOn: socketPath, cause: e });
}
