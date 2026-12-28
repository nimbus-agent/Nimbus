import { RollbackSection } from "../RollbackSection";
import type { DesktopUpdateView, Progress } from "./view-types";

function percent(p: Progress | null): number | null {
  const total = p?.total ?? 0;
  if (p === null || total <= 0) return null;
  return Math.min(100, Math.floor((p.downloaded / total) * 100));
}

interface ManagedUpdatesProps {
  readonly view: DesktopUpdateView;
  readonly checking: boolean;
  readonly installing: boolean;
  readonly busy: boolean;
  readonly progress: Progress | null;
  readonly onCheck: () => Promise<void>;
  readonly onInstall: () => Promise<void>;
  readonly onError: (message: string) => void;
  readonly onChanged: () => void;
}

/** The buttons, the offered version, the rollback and the install progress of a managed copy. */
export function ManagedUpdates({
  view,
  checking,
  installing,
  busy,
  progress,
  onCheck,
  onInstall,
  onError,
  onChanged,
}: ManagedUpdatesProps) {
  const pct = percent(progress);
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => {
            onCheck().catch(() => undefined);
          }}
          disabled={busy}
          className="px-3 py-1.5 text-sm rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
        >
          {checking ? "Checking…" : "Check for updates"}
        </button>
        {view.available !== null && (
          <button
            type="button"
            onClick={() => {
              onInstall().catch(() => undefined);
            }}
            disabled={busy}
            className="px-3 py-1.5 text-sm rounded border border-[var(--color-accent)] text-[var(--color-accent)] disabled:opacity-50"
          >
            Install {view.available.version} and restart
          </button>
        )}
      </div>

      {view.available === null && !checking && (
        <p className="text-sm text-[var(--color-text-muted)]">
          No update is waiting. Nimbus checks once a day.
        </p>
      )}

      {view.available !== null && (
        <div className="rounded border border-[var(--color-border)] p-3 text-sm">
          <div className="font-medium">Nimbus {view.available.version} is available</div>
          {view.available.notes !== null && (
            <pre className="mt-2 whitespace-pre-wrap text-xs text-[var(--color-text-muted)]">
              {view.available.notes}
            </pre>
          )}
        </div>
      )}

      <RollbackSection
        view={view.rollback}
        currentVersion={view.currentVersion}
        disabled={busy}
        onError={onError}
        onChanged={onChanged}
      />

      {(installing || view.installing) && (
        <output className="block text-sm">
          <div>
            {pct === 100 || progress === null
              ? "Installing the update; Nimbus will restart…"
              : "Downloading the update…"}
          </div>
          {pct !== null && pct < 100 && (
            <div className="mt-1 h-1 w-48 bg-[var(--color-border)] rounded overflow-hidden">
              <div
                data-testid="download-progress-bar"
                className="h-full bg-[var(--color-accent)]"
                style={{ width: `${pct}%` }}
              />
            </div>
          )}
        </output>
      )}
    </div>
  );
}
