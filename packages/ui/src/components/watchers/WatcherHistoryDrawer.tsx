import { useKeyedLoad } from "../../hooks/useKeyedLoad";
import { createIpcClient } from "../../ipc/client";
import type { WatcherHistoryEntry } from "../../ipc/types";

interface WatcherHistoryDrawerProps {
  readonly watcherId: string;
  readonly watcherName: string;
  readonly onClose: () => void;
}

const HISTORY_LIMIT = 50;

async function loadHistory(watcherId: string): Promise<ReadonlyArray<WatcherHistoryEntry>> {
  return (await createIpcClient().watcherListHistory(watcherId, HISTORY_LIMIT)).events;
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleString();
}

export function WatcherHistoryDrawer({
  watcherId,
  watcherName,
  onClose,
}: WatcherHistoryDrawerProps) {
  const { data: events, error } = useKeyedLoad(watcherId, loadHistory);

  return (
    <section
      aria-label={`History for ${watcherName}`}
      className="border rounded p-3 mt-2 bg-[var(--color-bg-subtle)] flex flex-col gap-2"
    >
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold">Fire history — last {HISTORY_LIMIT}</span>
        <button
          type="button"
          onClick={onClose}
          className="text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
        >
          Close
        </button>
      </div>
      {error && <p className="text-[var(--color-danger-text)] text-xs">{error}</p>}
      {events === null && !error && (
        <p className="text-xs text-[var(--color-fg-muted)]">Loading…</p>
      )}
      {events !== null && events.length === 0 && (
        <p className="text-xs text-[var(--color-fg-muted)]">No fires yet.</p>
      )}
      {events !== null && events.length > 0 && (
        <ul className="flex flex-col gap-1 max-h-64 overflow-y-auto">
          {events.map((ev) => (
            <li key={ev.firedAt} className="text-xs border-b border-[var(--color-border)] py-1">
              <div className="font-mono text-[var(--color-fg-muted)]">
                {formatTimestamp(ev.firedAt)}
              </div>
              {/* whitespace-pre-wrap + break-all: prevents data loss on large graph
                  predicate snapshots; the drawer's own max-h-64 overflow-y-auto scrolls. */}
              <div className="font-mono whitespace-pre-wrap break-all">{ev.conditionSnapshot}</div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
