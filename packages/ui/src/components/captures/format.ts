import type { CaptureDetail, CaptureSummary } from "../../ipc/types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Time left on a proposed action; past due reads as due (the next list call sweeps it). */
export function formatTimeLeft(expiresAt: number, nowMs: number): string {
  const d = expiresAt - nowMs;
  if (d <= 0) return "expiry due";
  if (d < HOUR) return `expires in ${Math.max(1, Math.floor(d / MIN))} min`;
  if (d < DAY) return `expires in ${Math.floor(d / HOUR)} h`;
  return `expires in ${Math.floor(d / DAY)} d`;
}

const PURGEABLE: ReadonlySet<string> = new Set(["executed", "failed", "rejected", "expired"]);

type Acted = Pick<CaptureSummary | CaptureDetail, "id" | "kind" | "state">;

/** Where the owner can act on this capture in its present state; null when nothing is left to do. */
export function whereToAct(c: Acted): string | null {
  if (c.state === "proposed" && c.kind === "action") {
    return 'Approve or decline this on the Approvals page, or in a terminal (which can only decline when [mcp_sink] approve_in is "desktop").';
  }
  if (c.state === "proposed") return "Accepting and rejecting happen in a terminal.";
  if (c.state === "live" || c.state === "accepted") return "Revoking happens in a terminal.";
  if (c.kind === "action" && PURGEABLE.has(c.state)) return "Purging happens in a terminal.";
  return null;
}

/**
 * The terminal commands that act on this capture. This page performs none of them; it only says what
 * to type. (A proposed action can also be approved or declined on the Approvals page.)
 */
export function terminalCommands(c: Acted): string[] {
  if (c.state === "proposed" && c.kind === "action") {
    // An agent-proposed action is approved in one step by `nimbus approvals` (agent door AD2).
    return [`nimbus approvals ${c.id}`, `nimbus approvals ${c.id} --decline`];
  }
  if (c.state === "proposed") {
    return [`nimbus captures accept ${c.id}`, `nimbus captures reject ${c.id}`];
  }
  if (c.state === "live" || c.state === "accepted") return [`nimbus captures revoke ${c.id}`];
  if (c.kind === "action" && PURGEABLE.has(c.state)) return [`nimbus captures purge ${c.id}`];
  return [];
}
