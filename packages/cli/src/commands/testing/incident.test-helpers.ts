import type { IncidentIpc } from "../incident.ts";
import type { SummaryLike } from "../incident-format.ts";

export const T = Date.UTC(2026, 10, 12, 8, 30);

export function summary(over: Partial<SummaryLike> = {}): SummaryLike {
  return {
    id: "inc_0123456789abcdef",
    triggerItemId: "pagerduty:PD1",
    triggerService: "pagerduty",
    service: "payment-service",
    title: "Payments latency",
    severity: "p1",
    status: "open",
    openedAtMs: T,
    version: 3,
    assembledAtMs: T + 60_000,
    checkedAtMs: T + 5 * 60_000,
    ...over,
  };
}

export function harness(replies: Record<string, unknown | ((p: unknown) => unknown)>) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { method: string; params: unknown }[] = [];
  const ipc = {
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "session.declareKind") return {};
      const r = replies[method];
      if (r instanceof Error) throw r;
      return typeof r === "function" ? (r as (p: unknown) => unknown)(params) : r;
    },
  } as unknown as IncidentIpc;
  return {
    out,
    err,
    calls,
    ipc,
    sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
  };
}
