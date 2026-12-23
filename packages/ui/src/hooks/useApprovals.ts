import { useCallback } from "react";
import type { JsonRpcNotification } from "../ipc/types";
import { useIpcQuery } from "./useIpcQuery";
import { useIpcSubscription } from "./useIpcSubscription";

/** One waiting proposal, as `approvals.list` sends it. The gateway has escaped the agent's text. */
export interface Proposal {
  readonly id: string;
  readonly actionType: string;
  readonly wave: number | null;
  readonly typedConfirm: boolean;
  readonly label: string | null;
  readonly labelSource: string;
  readonly summary: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface ProposalDetail extends Proposal {
  readonly state: string;
  readonly inputLines: readonly string[];
}

const EVERY_MS = 60_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Shallow, like `asCaptureList`; `null` = nothing usable yet. */
function asProposals(v: unknown): readonly Proposal[] | null {
  return isRecord(v) && Array.isArray(v["proposals"]) ? (v["proposals"] as Proposal[]) : null;
}

function asDetail(v: unknown): ProposalDetail | null {
  if (!isRecord(v) || typeof v["id"] !== "string" || !Array.isArray(v["inputLines"])) return null;
  return v as unknown as ProposalDetail;
}

/** Calls `refetch` when the gateway says the queue changed (`approvals.changed`). */
function useQueueChanged(refetch: () => void): void {
  const onNotification = useCallback(
    (n: JsonRpcNotification) => {
      if (n.method === "approvals.changed") refetch();
    },
    [refetch],
  );
  useIpcSubscription<JsonRpcNotification>("gateway://notification", onNotification);
}

export function useApprovals() {
  const q = useIpcQuery<unknown>("approvals.list", EVERY_MS, undefined, { refetchOnFocus: true });
  useQueueChanged(q.refetch);
  return { proposals: asProposals(q.data), error: q.error, refetch: q.refetch };
}

/** How many wait, for the sidebar; `undefined` until the gateway answered. */
export function useApprovalsWaiting(): number | undefined {
  return useApprovals().proposals?.length;
}

export function useProposal(id: string) {
  const q = useIpcQuery<unknown>("approvals.get", EVERY_MS, { id }, { refetchOnFocus: true });
  useQueueChanged(q.refetch);
  return { proposal: asDetail(q.data), error: q.error, refetch: q.refetch };
}
