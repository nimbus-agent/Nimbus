/** One watcher of the list, with its history drawer under it. */

import type { WatcherSummary } from "../../ipc/types";
import { WatcherHistoryDrawer } from "./WatcherHistoryDrawer";

function formatTimestamp(ms: number | null): string {
  if (ms === null) return "Never fired";
  return new Date(ms).toLocaleString();
}

interface WatcherRowProps {
  readonly watcher: WatcherSummary;
  readonly disabled: boolean;
  readonly historyOpen: boolean;
  readonly onToggle: (w: WatcherSummary) => void;
  readonly onDelete: (w: WatcherSummary) => void;
  readonly onToggleHistory: (id: string) => void;
}

export function WatcherRow({
  watcher,
  disabled,
  historyOpen,
  onToggle,
  onDelete,
  onToggleHistory,
}: WatcherRowProps) {
  return (
    <>
      <tr>
        <td className="py-2 px-3 font-medium">{watcher.name}</td>
        <td className="py-2 px-3 text-sm text-[var(--color-fg-muted)]">{watcher.condition_type}</td>
        <td className="py-2 px-3 text-sm" data-testid={`last-fired-${watcher.id}`}>
          {formatTimestamp(watcher.last_fired_at)}
        </td>
        <td className="py-2 px-3">
          <input
            type="checkbox"
            aria-label={`${watcher.name} enabled`}
            checked={watcher.enabled === 1}
            disabled={disabled}
            onChange={() => onToggle(watcher)}
          />
        </td>
        <td className="py-2 px-3 flex gap-2">
          <button
            type="button"
            aria-label={`History for ${watcher.name}`}
            onClick={() => onToggleHistory(watcher.id)}
            className="text-xs border rounded px-2 py-0.5"
          >
            History
          </button>
          <button
            type="button"
            aria-label={`Delete watcher ${watcher.name}`}
            disabled={disabled}
            onClick={() => onDelete(watcher)}
            className="text-[var(--color-danger-text)] text-sm disabled:opacity-40"
          >
            Delete
          </button>
        </td>
      </tr>
      {historyOpen && (
        <tr>
          <td colSpan={5} className="px-3 pb-3">
            <WatcherHistoryDrawer
              watcherId={watcher.id}
              watcherName={watcher.name}
              onClose={() => onToggleHistory(watcher.id)}
            />
          </td>
        </tr>
      )}
    </>
  );
}
