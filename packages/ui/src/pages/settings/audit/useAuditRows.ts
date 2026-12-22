import { useCallback, useEffect, useMemo } from "react";
import { useIpcQuery } from "../../../hooks/useIpcQuery";
import { useIpcSubscription } from "../../../hooks/useIpcSubscription";
import { createIpcClient } from "../../../ipc/client";
import type { JsonRpcNotification } from "../../../ipc/types";
import { useNimbusStore } from "../../../store";
import { splitActionType } from "./audit-row-utils";

const POLL_MS = 60_000;
const MAX_ROWS = 1_000;

function extractRunId(actionType: string, actionJson: string): string | null {
  if (actionType !== "workflow.run.completed") return null;
  try {
    const parsed = JSON.parse(actionJson) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      return typeof rec["runId"] === "string" ? rec["runId"] : null;
    }
  } catch {
    // Malformed JSON — treat as no runId.
  }
  return null;
}

/**
 * The most recent audit rows, narrowed by the filter chips and by `runId`, refreshed on a poll and
 * when the gateway says the log grew; the stored summary is refreshed with them.
 */
export function useAuditRows(runIdFilter: string | null) {
  const filter = useNimbusStore((s) => s.auditFilter);
  const setSummary = useNimbusStore((s) => s.setAuditSummary);

  const {
    data: rawRows,
    error: listError,
    refetch: refetchList,
  } = useIpcQuery<
    Array<{
      id: number;
      actionType: string;
      hitlStatus: "approved" | "rejected" | "not_required" | "standing_approved";
      actionJson: string;
      timestamp: number;
    }>
  >("audit.list", POLL_MS, { limit: MAX_ROWS });

  const refreshSummary = useCallback(async () => {
    try {
      const next = await createIpcClient().auditGetSummary();
      setSummary(next);
    } catch {
      // Summary failure is non-fatal — keep the prior snapshot, just don't update it.
    }
  }, [setSummary]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rawRows?.length is a trigger for summary refresh, not read inside the effect
  useEffect(() => {
    refreshSummary().catch(() => undefined);
  }, [refreshSummary, rawRows?.length]);

  const onNotification = useCallback(
    (n: JsonRpcNotification) => {
      if (n.method === "audit.entryAppended" || n.method === "data.delete.completed") {
        refetchList();
      }
    },
    [refetchList],
  );
  useIpcSubscription<JsonRpcNotification>("gateway://notification", onNotification);

  const displayRows = useMemo(() => {
    if (rawRows === null) return [];
    return rawRows.map((r) => {
      const { service, action } = splitActionType(r.actionType);
      return {
        id: r.id,
        tsIso: new Date(r.timestamp).toISOString(),
        service,
        action,
        outcome: r.hitlStatus,
        rowHash: "", // not present in `audit.list`; populated only in the export pipeline
        actor: "",
        runId: extractRunId(r.actionType, r.actionJson),
      };
    });
  }, [rawRows]);

  const filteredRows = useMemo(() => {
    return displayRows.filter((row) => {
      if (filter.service !== "" && row.service !== filter.service) return false;
      if (filter.outcome !== "all" && row.outcome !== filter.outcome) return false;
      const ms = Date.parse(row.tsIso);
      if (filter.sinceMs !== null && ms < filter.sinceMs) return false;
      if (filter.untilMs !== null && ms > filter.untilMs + 86_399_000) return false;
      return true;
    });
  }, [displayRows, filter]);

  const availableServices = useMemo(() => {
    const set = new Set<string>();
    for (const r of displayRows) set.add(r.service);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [displayRows]);

  const runIdFilteredRows = useMemo(() => {
    if (runIdFilter === null) return filteredRows;
    return filteredRows.filter((row) => row.runId === runIdFilter);
  }, [filteredRows, runIdFilter]);

  return {
    listError,
    refetchList,
    totalCount: displayRows.length,
    availableServices,
    rows: runIdFilteredRows,
  };
}
