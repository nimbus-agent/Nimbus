import type { DiscoveryProvider } from "../../federation/discovery.ts";
import { PANIC_LATCHED } from "../../panic/panic-latch.ts";

/** The two log levels the advertise outcome needs (the boot logger, read only when there is something to say). */
export interface AdvertiseLog {
  debug(msg: string): void;
  warn(fields: Readonly<Record<string, unknown>>, msg: string): void;
}

/**
 * Announce this gateway over mDNS, fire-and-forget, without ever leaving an unhandled rejection.
 * A refusal under the panic latch (`nimbus panic` tripped it between the LAN listener starting and
 * this call) is expected and logged at debug; any other failure is logged as a warning with the
 * error. The returned promise always resolves.
 */
export function advertiseUnlessPanicked(
  discovery: Pick<DiscoveryProvider, "advertise">,
  instanceName: string,
  port: number,
  log: () => AdvertiseLog,
): Promise<void> {
  return discovery.advertise(instanceName, port).catch((err: unknown) => {
    if (err instanceof Error && err.message === PANIC_LATCHED) {
      log().debug(`federation: mDNS advertise skipped (${PANIC_LATCHED})`);
      return;
    }
    log().warn({ err }, "federation: mDNS advertise failed");
  });
}
