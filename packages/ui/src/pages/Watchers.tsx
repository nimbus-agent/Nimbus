import { useState } from "react";
import { ListTable } from "../components/chrome/ListTable";
import { CreateWatcherDialog } from "../components/watchers/CreateWatcherDialog";
import { WatcherRow } from "../components/watchers/WatcherRow";
import { useConfirm } from "../hooks/useConfirm";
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
  const [failure, setFailure] = useState<string | null>(null);
  const confirm = useConfirm();

  function reportFailure(action: "Pause" | "Resume" | "Delete", name: string, reason: unknown) {
    const text = reason instanceof Error ? reason.message : String(reason);
    setFailure(`${action} of ${name} failed: ${text}`);
  }

  function handleToggleHistory(id: string) {
    setOpenHistoryForId((prev) => (prev === id ? null : id));
  }

  async function handleToggle(w: WatcherSummary) {
    if (actionInFlight) return;
    setFailure(null);
    setActionInFlight(w.id);
    try {
      if (w.enabled === 1) {
        await createIpcClient().watcherPause(w.id);
      } else {
        await createIpcClient().watcherResume(w.id);
      }
      refetch();
    } catch (err) {
      reportFailure(w.enabled === 1 ? "Pause" : "Resume", w.name, err);
    } finally {
      setActionInFlight(null);
    }
  }

  async function handleDelete(w: WatcherSummary) {
    const ok = await confirm({
      title: `Delete watcher "${w.name}"?`,
      description: "The watcher and its history are deleted. This cannot be undone.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    setFailure(null);
    setActionInFlight(w.id);
    try {
      await createIpcClient().watcherDelete(w.id);
      refetch();
    } catch (err) {
      reportFailure("Delete", w.name, err);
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

      {failure !== null && (
        <p role="alert" className="text-[var(--color-danger-text)] text-sm">
          {failure}
        </p>
      )}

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

      {confirm.modal}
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
