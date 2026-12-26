import { type ReactNode, useMemo } from "react";
import {
  ApprovalsContext,
  type ApprovalsState,
  asProposals,
  useQueueChanged,
} from "../hooks/useApprovals";
import { useIpcQuery } from "../hooks/useIpcQuery";

/** Owns the one list query, so the sidebar's count and the Approvals page never ask twice. */
export function ApprovalsProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const { data, error, refetch } = useIpcQuery<unknown>("approvals.list", 60_000, undefined, {
    refetchOnFocus: true,
  });
  useQueueChanged(refetch);
  const value = useMemo<ApprovalsState>(
    () => ({ proposals: asProposals(data), error, refetch }),
    [data, error, refetch],
  );
  return <ApprovalsContext.Provider value={value}>{children}</ApprovalsContext.Provider>;
}
