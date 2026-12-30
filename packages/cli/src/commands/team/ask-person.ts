/** `nimbus team query` and `team invoke` can wait minutes for a person at the colleague's computer, `team vault put` for you. */

import { COLLEAGUE_RPC_TIMEOUT_MS, INTERACTIVE_RPC_TIMEOUT_MS } from "../../lib/rpc-timeouts.ts";
import type { TeamCommand } from "./types.ts";

/** How long `cmd` waits for this gateway; `undefined` keeps the client's usual limit. */
export function requestTimeoutFor(cmd: TeamCommand): number | undefined {
  if (cmd.kind === "vaultPut") return INTERACTIVE_RPC_TIMEOUT_MS;
  return cmd.kind === "query" || cmd.kind === "invoke" ? COLLEAGUE_RPC_TIMEOUT_MS : undefined;
}

const NOTICE_AFTER_MS = 2_000;

/**
 * Runs `ask`. When the answer takes longer than two seconds, one line says what this waits for, on the
 * error output, so a piped answer stays clean.
 */
export async function askPerson<T>(
  ask: () => Promise<T>,
  noticeAfterMs: number = NOTICE_AFTER_MS,
): Promise<T> {
  const timer = setTimeout(() => {
    process.stderr.write(
      "Waiting for your colleague's gateway: somebody there may have to approve it (up to 10 minutes). Ctrl+C stops waiting, but does not take the request back.\n",
    );
  }, noticeAfterMs);
  try {
    return await ask();
  } finally {
    clearTimeout(timer);
  }
}
