import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { PanelError } from "../../components/settings/PanelError";
import { PanelHeader } from "../../components/settings/PanelHeader";
import { useIpcSubscription } from "../../hooks/useIpcSubscription";
import { RollbackSection, type RollbackView } from "./RollbackSection";

/**
 * Phase 9 slice 4a: the desktop app updates itself (the gateway and the CLI are inside it). The
 * shell's updater does the work (`desktop_update_*` commands); the gateway's own `updater.*`
 * methods are not reachable from here, since a desktop gateway defers to the app.
 */
export interface DesktopUpdateView {
  readonly channel: "managed" | "apt" | "yum" | "unsupported";
  readonly reason: string | null;
  readonly currentVersion: string;
  readonly available: {
    readonly version: string;
    readonly date: string | null;
    readonly notes: string | null;
  } | null;
  readonly installing: boolean;
  readonly lastError: {
    readonly targetVersion: string;
    readonly message: string;
    readonly at: number;
    /** "rollback" when a rollback failed (slice 4c-2b). */
    readonly kind?: "rollback";
  } | null;
  readonly rollback: RollbackView;
}

interface Progress {
  readonly downloaded: number;
  readonly total: number | null;
}

export const PROGRESS_EVENT = "desktop-update://progress";
export const AVAILABLE_EVENT = "desktop-update://available";
/** The shell opened this panel because the update's gateway failed to start twice (slice 4c-3). */
export const SUGGESTED_EVENT = "desktop-rollback://suggested";
/** The supervisor's state: whether a rollback is offered depends on the gateway's health. */
export const SUPERVISOR_EVENT = "supervisor://state";

function percent(p: Progress | null): number | null {
  const total = p?.total ?? 0;
  if (p === null || total <= 0) return null;
  return Math.min(100, Math.floor((p.downloaded / total) * 100));
}

function PackageManagerLine({ channel }: { readonly channel: "apt" | "yum" }) {
  const command = channel === "apt" ? "sudo apt upgrade" : "sudo dnf upgrade";
  const back =
    channel === "apt" ? "sudo apt install nimbus=<version>" : "sudo dnf downgrade nimbus";
  return (
    <p className="text-sm">
      This copy of Nimbus was installed as a {channel === "apt" ? ".deb" : ".rpm"} package, so your
      package manager updates it: <code className="font-mono">{command}</code>. It also goes back to
      an earlier version: <code className="font-mono">{back}</code>.
    </p>
  );
}

export function UpdatesPanel() {
  const [view, setView] = useState<DesktopUpdateView | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await invoke<DesktopUpdateView>("desktop_update_status"));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  // A check (background, requested by `nimbus update`, or this panel's) changed what is offered
  // while the panel is open: a version, or null when an earlier offer is withdrawn.
  useIpcSubscription<string | null>(AVAILABLE_EVENT, () => {
    load().catch(() => undefined);
  });
  useIpcSubscription<Progress>(PROGRESS_EVENT, setProgress);
  useIpcSubscription<string>(SUGGESTED_EVENT, () => {
    load().catch(() => undefined);
  });
  useIpcSubscription<unknown>(SUPERVISOR_EVENT, () => {
    load().catch(() => undefined);
  });

  const onCheck = async () => {
    setChecking(true);
    try {
      setView(await invoke<DesktopUpdateView>("desktop_update_check"));
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setChecking(false);
    }
  };

  const onInstall = async () => {
    setInstalling(true);
    setProgress(null);
    try {
      // Resolves only if the app is about to restart; on Windows the installer takes over first.
      await invoke("desktop_update_install");
    } catch (e) {
      setError(String(e));
      setInstalling(false);
      // Re-read the status (an install refused before its stop changes nothing else) without
      // clearing the error just shown.
      invoke<DesktopUpdateView>("desktop_update_status")
        .then(setView)
        .catch(() => undefined);
    }
  };

  const busy =
    checking ||
    installing ||
    view?.installing === true ||
    view?.rollback.preparing === true ||
    view?.rollback.rollingBack === true;
  const pct = percent(progress);

  return (
    <section className="p-6 space-y-6">
      <PanelHeader
        title="Updates"
        description="Nimbus updates itself, the gateway and the command line together. Every update is signed and checked before it installs; the gateway stops while it installs and Nimbus restarts."
      />
      {error !== null && <PanelError message={`Update error: ${error}`} onRetry={load} />}

      {view !== null && (
        <div className="text-sm space-y-2">
          <div>
            <span className="text-[var(--color-text-muted)]">Current version:</span>{" "}
            <span className="font-mono">{view.currentVersion}</span>
          </div>
          {(view.channel === "apt" || view.channel === "yum") && (
            <PackageManagerLine channel={view.channel} />
          )}
          {view.channel === "unsupported" && (
            <p className="text-sm">Updates are off: {view.reason ?? "not supported here"}.</p>
          )}
          {view.lastError !== null && (
            <p role="alert" className="text-sm text-red-600">
              {view.lastError.kind === "rollback"
                ? `The rollback to ${view.lastError.targetVersion} did not happen: `
                : `The update to ${view.lastError.targetVersion} did not install: `}
              {view.lastError.message}
            </p>
          )}
        </div>
      )}

      {view?.channel === "managed" && (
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
            onError={setError}
            onChanged={() => {
              invoke<DesktopUpdateView>("desktop_update_status")
                .then(setView)
                .catch(() => undefined);
            }}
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
      )}
    </section>
  );
}
