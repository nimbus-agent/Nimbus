import { useState } from "react";
import { ListTable } from "../components/chrome/ListTable";
import { CreateWatcherDialog } from "../components/watchers/CreateWatcherDialog";
import { WatcherRow } from "../components/watchers/WatcherRow";
import { useIpcQuery } from "../hooks/useIpcQuery";
import { createIpcClient } from "../ipc/client";
import type { WatcherListResult, WatcherSummary } from "../ipc/types";
import { useNimbusStore } from "../store";

export function Watchers() {
  const connectionState = useNimbusStore((s) => s.connectionState);
  const offline = connectionState !== "connected";

  const { data, error, isLoading, refetch } = useIpcQuery<WatcherListResult>(
    "watcher.list",
    30_000,
  );

  const [showCreate, setShowCreate] = useState(false);
  const [actionInFlight, setActionInFlight] = useState<string | null>(null);
  const [openHistoryForId, setOpenHistoryForId] = useState<string | null>(null);

  function handleToggleHistory(id: string) {
    setOpenHistoryForId((prev) => (prev === id ? null : id));
  }

  async function handleToggle(w: WatcherSummary) {
    if (actionInFlight) return;
    setActionInFlight(w.id);
    try {
      if (w.enabled === 1) {
        await createIpcClient().watcherPause(w.id);
      } else {
        await createIpcClient().watcherResume(w.id);
      }
      refetch();
    } finally {
      setActionInFlight(null);
    }
  }

  async function handleDelete(w: WatcherSummary) {
    if (!globalThis.confirm(`Delete watcher "${w.name}"?`)) return;
    setActionInFlight(w.id);
    try {
      await createIpcClient().watcherDelete(w.id);
      refetch();
    } finally {
      setActionInFlight(null);
    }
  }

  return (
    <div className="p-6 flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Watchers</h1>
        <button
          type="button"
          disabled={offline}
          onClick={() => setShowCreate(true)}
          className="px-3 py-1 rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] text-sm disabled:opacity-40"
        >
          New watcher
        </button>
      </div>

      <ListTable
        isLoading={isLoading}
        error={error}
        headers={["Name", "Condition", "Last fired", "Enabled", ""]}
        rows={data?.watchers.map((w) => (
          <WatcherRow
            key={w.id}
            watcher={w}
            disabled={offline || actionInFlight !== null}
            historyOpen={openHistoryForId === w.id}
            onToggle={handleToggle}
            onDelete={handleDelete}
            onToggleHistory={handleToggleHistory}
          />
        ))}
      />

      {showCreate && (
        <CreateWatcherDialog
          onClose={() => setShowCreate(false)}
          onCreated={() => {
            setShowCreate(false);
            refetch();
          }}
        />
      )}
    </div>
  );
}
