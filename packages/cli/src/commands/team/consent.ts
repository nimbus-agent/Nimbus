/** `nimbus team consent`: answers a colleague's request for a shared namespace by its id. */

import { sayNotWaiting } from "../../lib/say-not-waiting.ts";
import type { TeamRpcClient } from "./types.ts";

export async function respondToConsent(
  client: TeamRpcClient,
  requestId: string,
  approved: boolean,
): Promise<void> {
  try {
    const r = await client.call<{ matched?: boolean }>("federation.consentRespond", {
      requestId,
      approved,
    });
    if (r.matched === false) {
      sayNotWaiting(requestId);
    } else {
      process.stdout.write(`consent ${approved ? "approved" : "denied"} for ${requestId}\n`);
    }
  } catch (e) {
    process.stderr.write(
      `Error responding to consent request: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    process.exitCode = 1;
  }
}
