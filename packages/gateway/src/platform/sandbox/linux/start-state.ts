/** What the runner knows about whether the forwarder can start here, and when to try again. */

import { runForwarderStartProbe } from "../linux-forwarder.ts";
import { buildForwarderInnerFlags } from "./bwrap-argv.ts";

export const START_PROBE_NOT_RUN = "the network forwarder's start probe has not run";

export type StartProbe = {
  /** The reason the forwarder cannot start here, `START_PROBE_NOT_RUN` before it ran, or null. */
  failure(): string | null;
  /** Runs the probe unless a settled answer is already held. */
  ensureRun(): Promise<void>;
  /**
   * A timeout says the machine was busy, not that it cannot do this, so it is not kept: whoever asks
   * still gets the refusal, and starts another try in the background for the next one to read.
   */
  reprobeAfterTimeout(): void;
};

type StartProbeInputs = {
  bwrapPath: string | null;
  helperPath: string | null;
  helperAvailable: boolean;
  seccompPath: string;
  timeoutMs: number | undefined;
  /** The real start, unless a test stands in for it. */
  run?: typeof runForwarderStartProbe;
};

function startFailureText(failure: string | null): string | null {
  return failure === null ? null : `the network forwarder cannot start here: ${failure}`;
}

export function createStartProbe(inputs: StartProbeInputs): StartProbe {
  const { bwrapPath, helperPath, helperAvailable, seccompPath, timeoutMs } = inputs;
  const run = inputs.run ?? runForwarderStartProbe;
  const probeTimeout = timeoutMs === undefined ? {} : { timeoutMs };
  let failure: string | null = START_PROBE_NOT_RUN;
  let timedOut = false;
  let probing: Promise<void> | null = null;

  /** One at a time, each bounded by the probe's own timeout. */
  const start = (): Promise<void> => {
    if (bwrapPath === null || helperPath === null || !helperAvailable) return Promise.resolve();
    probing ??= run({
      bwrapPath,
      helperPath,
      seccompPath,
      buildInnerFlags: buildForwarderInnerFlags,
      ...probeTimeout,
    }).then((result) => {
      failure = startFailureText(result.failure);
      timedOut = result.timedOut;
      probing = null;
    });
    return probing;
  };

  return {
    failure: () => failure,
    ensureRun: () => (failure === START_PROBE_NOT_RUN || timedOut ? start() : Promise.resolve()),
    reprobeAfterTimeout: () => {
      if (timedOut) void start();
    },
  };
}
