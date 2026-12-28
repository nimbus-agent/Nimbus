import { createContext, useCallback, useContext } from "react";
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

/** The last approval started here. */
export interface LastApproval {
  readonly id: string;
  readonly actionType: string;
  /** How it ended; `null` while its dialogs are open or its action runs. */
  readonly ended: string | null;
}

export interface ApprovalsState {
  /** `null` until a usable list came. */
  readonly proposals: readonly Proposal[] | null;
  readonly error: string | null;
  refetch: () => void;
  /** Kept above the page, so that its end is seen after another proposal or page was opened. */
  readonly last: LastApproval | null;
  /** Asks the shell to approve; does nothing while an earlier approval has not ended. */
  approve: (p: Pick<Proposal, "id" | "actionType">) => Promise<void>;
}

/** The one list the sidebar's count and the page share (`ApprovalsProvider`). */
export const ApprovalsContext = createContext<ApprovalsState | null>(null);

const EVERY_MS = 60_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Shallow, like `asCaptureList`; `null` = nothing usable yet. */
export function asProposals(v: unknown): readonly Proposal[] | null {
  return isRecord(v) && Array.isArray(v["proposals"]) ? (v["proposals"] as Proposal[]) : null;
}

function asDetail(v: unknown): ProposalDetail | null {
  if (!isRecord(v) || typeof v["id"] !== "string" || !Array.isArray(v["inputLines"])) return null;
  return v as unknown as ProposalDetail;
}

/** Calls `refetch` when the gateway says the queue changed (`approvals.changed`). */
export function useQueueChanged(refetch: () => void): void {
  const onNotification = useCallback(
    (n: JsonRpcNotification) => {
      if (n.method === "approvals.changed") refetch();
    },
    [refetch],
  );
  useIpcSubscription<JsonRpcNotification>("gateway://notification", onNotification);
}

export function useApprovals(): ApprovalsState {
  const v = useContext(ApprovalsContext);
  if (v === null) throw new Error("useApprovals must be used inside <ApprovalsProvider>");
  return v;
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
