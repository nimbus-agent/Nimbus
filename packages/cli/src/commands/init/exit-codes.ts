/** The exit code each outcome of `nimbus init` maps to. */

import type { InitOutcome } from "./types.ts";

/**
 * The documented exit codes. Distinct on purpose: `init` is the first command a
 * new user runs, and "the Gateway never came up" (2) must never be
 * indistinguishable from "indexed, nothing to suggest yet" (0).
 *
 * Kept in step with the `Exit codes:` block in HELP_LINES and the
 * `nimbus init` section of docs/cli/getting-started.md.
 */
export const INIT_EXIT = {
  /** Indexed. A `nimbus why` target may or may not have been found. */
  ok: 0,
  /** Usage: an invalid `--role`. */
  usage: 1,
  /** The Gateway never became ready. Nothing was indexed. */
  gatewayUnavailable: 2,
  /** The Gateway is reachable, but this repository was not indexed. */
  notIndexed: 3,
} as const;

export function initExitCode(outcome: InitOutcome): number {
  switch (outcome.kind) {
    case "indexed":
    case "config-only":
    case "no-repo":
      return INIT_EXIT.ok;
    case "gateway-unavailable":
      return INIT_EXIT.gatewayUnavailable;
    case "restart-required":
    case "index-failed":
      return INIT_EXIT.notIndexed;
  }
}
