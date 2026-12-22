/** `nimbus index regraph`: one blocking call that re-runs the graph populators. */

import { BATCH_RPC_TIMEOUT_MS } from "../../lib/rpc-timeouts.ts";
import { withGatewayIpc } from "../../lib/with-gateway-ipc.ts";

type RegraphSummary = { scanned: number; graphed: number; skipped: number };

export async function runRegraph(args: string[]): Promise<void> {
  const json = args.includes("--json");
  // Unlike `reembed`/`rebody` above, `index.regraph` is NOT job-registry backed: the
  // handler awaits `regraphAllItems` over every indexed item, so the whole re-walk
  // happens inside this one call and needs the batch budget.
  const result = await withGatewayIpc(
    (c) => c.call<RegraphSummary>("index.regraph", null),
    undefined,
    { requestTimeoutMs: BATCH_RPC_TIMEOUT_MS },
  );
  if (json) {
    console.log(JSON.stringify(result));
  } else {
    // `graphed` counts items that actually wrote graph rows, not items dispatched.
    console.log(
      `regraph: scanned ${String(result.scanned)}, graphed ${String(result.graphed)}, skipped ${String(result.skipped)}`,
    );
  }
  if (result.skipped > 0) {
    console.error(
      `WARN: ${String(result.skipped)} item(s) failed to graph — see the gateway log for per-item errors.`,
    );
  }
}
