/** The exit codes of `nimbus fleet`. */

/**
 * `disabled`/`notFound` mirror the JSON-RPC codes `fleet-rpc.ts` throws for the same two refusals
 * (`-32000` "not running", `-32602` "no such job") — distinct exit codes so a wrapper script can
 * tell "the fleet isn't on" apart from "you mistyped the job name" without parsing stderr text.
 * `deferred` and `failed` mirror `FleetRunSummary.outcome`; `completed`/`yielded` both exit 0 — a
 * yielded run is a host-activity boundary stopping the run early, not a failure of the run itself.
 */
export const FLEET_EXIT_CODES = {
  ok: 0,
  usage: 1,
  disabled: 2,
  notFound: 3,
  deferred: 4,
  failed: 5,
} as const;
