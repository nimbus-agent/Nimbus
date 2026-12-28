import { emit } from "@tauri-apps/api/event";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApprovalsContext,
  type ApprovalsState,
  asProposals,
  type LastApproval,
  useQueueChanged,
} from "../hooks/useApprovals";
import { useIpcQuery } from "../hooks/useIpcQuery";
import { outcomeText } from "../ipc/approve-proposal";
import { createIpcClient } from "../ipc/client";

async function askShell(id: string): Promise<string> {
  try {
    return outcomeText(await createIpcClient().approveProposal(id));
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Owns the one list query, so the sidebar's count and the Approvals page never ask twice. */
export function ApprovalsProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const { data, error, refetch } = useIpcQuery<unknown>("approvals.list", 60_000, undefined, {
    refetchOnFocus: true,
  });
  useQueueChanged(refetch);
  const [last, setLast] = useState<LastApproval | null>(null);
  const underWay = useRef(false);
  const approve = useCallback<ApprovalsState["approve"]>(async ({ id, actionType }) => {
    if (underWay.current) return;
    underWay.current = true;
    setLast({ id, actionType, ended: null });
    const ended = await askShell(id);
    underWay.current = false;
    setLast({ id, actionType, ended });
  }, []);
  const proposals = useMemo(() => asProposals(data), [data]);
  const waiting = proposals?.length ?? 0;
  useEffect(() => {
    // The tray's "Approvals (2)".
    emit("tray://approvals-waiting", waiting).catch(() => undefined);
  }, [waiting]);
  const value = useMemo<ApprovalsState>(
    () => ({ proposals, error, refetch, last, approve }),
    [proposals, error, refetch, last, approve],
  );
  return <ApprovalsContext.Provider value={value}>{children}</ApprovalsContext.Provider>;
}
