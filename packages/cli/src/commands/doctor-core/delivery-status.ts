/** `nimbus doctor` lines for what reaches the owner: notifications, the capture sink and the morning briefing. */

import type { IPCClient } from "../../ipc-client/index.ts";
import { type BriefingStatusLike, doctorBriefingLines } from "../briefing-format.ts";
import { doctorCapturesLines, parseStatus } from "../captures-format.ts";
import { doctorNotificationsLine, parseNotificationsStatus } from "../notifications-format.ts";
import { askGateway, printReport } from "./rpc-check.ts";

/**
 * OS notifications (pre-S3 item E): `[info]` when off by the owner's choice, `[warn]` when they
 * should work and do not (see `doctorNotificationsLine`). Tolerant of an older gateway that does not
 * serve `notifications.status` (-32601) — doctor stays quiet rather than failing. Any OTHER RPC
 * failure is a `[warn]`: the check did not complete, and reading that as healthy would be a false
 * all-clear. A malformed response is reported, not thrown, so one bad line cannot hide the rest of
 * the sweep.
 */
export async function doctorPrintNotifications(client: Pick<IPCClient, "call">): Promise<number> {
  const answer = await askGateway("Notifications: status check failed", () =>
    client.call<unknown>("notifications.status", {}),
  );
  if (!answer.answered) return answer.exit;
  return printReport("Notifications", () => {
    const { line, exit } = doctorNotificationsLine(parseNotificationsStatus(answer.raw));
    return { lines: [line], exit };
  });
}

/**
 * MCP capture sink: silent when off by config, `[ok]`/`[info]` when on, `[warn]` for a full queue or
 * an invalid `[mcp_sink]`. Quiet on an older gateway (-32601); any other failure is a `[warn]`.
 */
export async function doctorPrintCaptures(client: Pick<IPCClient, "call">): Promise<number> {
  const answer = await askGateway("MCP capture sink: status check failed", () =>
    client.call<unknown>("capture.status", {}),
  );
  if (!answer.answered) return answer.exit;
  return printReport("MCP capture sink", () => doctorCapturesLines(parseStatus(answer.raw)));
}

/**
 * Morning briefing (Phase 10 MB5): silent when `[briefing]` and `[briefing.deadlines]` are both off,
 * `[warn]` for an enabled section with no connected source or a failed scheduled run, `[info]` when
 * notifications will not show, `[ok]` otherwise with the next fire. Quiet on an older gateway (-32601);
 * any other failure is a `[warn]` (a skipped check must not read as healthy).
 */
export async function doctorPrintBriefing(client: Pick<IPCClient, "call">): Promise<number> {
  const answer = await askGateway("Morning briefing: status check failed", () =>
    client.call<unknown>("briefing.status", {}),
  );
  if (!answer.answered) return answer.exit;
  const { raw } = answer;
  return printReport("Morning briefing", () => {
    if (raw === null || typeof raw !== "object") throw new TypeError("unexpected status reply");
    return doctorBriefingLines(raw as BriefingStatusLike);
  });
}
