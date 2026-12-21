/**
 * The steps `nimbus panic` runs, in the order it runs them (spec § Step order): listeners first,
 * so nothing can re-pair or re-authenticate while the stores are emptied, then the bearers, then
 * the stores, then the keys.
 */
export type PanicStepName =
  | "lan_stop"
  | "chatops_stop"
  | "http_bearers"
  | "delegations"
  | "federation_grants"
  | "lan_pairings"
  | "identity_key"
  | "signing_keys";

export const PANIC_STEP_ORDER: readonly PanicStepName[] = [
  "lan_stop",
  "chatops_stop",
  "http_bearers",
  "delegations",
  "federation_grants",
  "lan_pairings",
  "identity_key",
  "signing_keys",
];

/**
 * One step's outcome. `count` is a number of things closed or rotated, never a value; `error` is a
 * message for the owner and never carries a secret.
 */
export type StepResult = {
  outcome: "done" | "nothing_to_do" | "failed";
  count: number;
  error?: string;
};
