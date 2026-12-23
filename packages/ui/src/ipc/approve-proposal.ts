/** What the shell's `approve_proposal` answers when nothing refused it. */
export type ApproveOutcome =
  | { readonly outcome: "cancelled" }
  | { readonly outcome: "unknown" }
  | {
      readonly outcome: "settled";
      readonly result: {
        readonly state: string;
        readonly outcomeRef?: string;
        readonly errorCode?: string;
        readonly reason?: string;
      };
    };

/** One sentence for the page. The gateway's strings are shown through `showInvisible` by the caller. */
export function outcomeText(o: ApproveOutcome): string {
  if (o.outcome === "cancelled") return "Cancelled. Nothing was run.";
  if (o.outcome === "unknown") {
    return "The connection to Nimbus was lost. The action may have run: check its state here before you do anything else.";
  }
  const { state, outcomeRef, errorCode, reason } = o.result;
  const extra = [outcomeRef, errorCode, reason].filter((s) => s !== undefined && s !== "");
  const head = state === "executed" ? "Done" : `Not done (${state})`;
  return extra.length === 0 ? `${head}.` : `${head}: ${extra.join(", ")}`;
}
