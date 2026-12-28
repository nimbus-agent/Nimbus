import { invoke } from "@tauri-apps/api/core";
import { PanelError } from "../../components/settings/PanelError";
import { PanelHeader } from "../../components/settings/PanelHeader";
import { ManagedUpdates } from "./UpdatesPanel/ManagedUpdates";
import { useDesktopUpdate } from "./UpdatesPanel/useDesktopUpdate";
import type { DesktopUpdateView } from "./UpdatesPanel/view-types";

export {
  AVAILABLE_EVENT,
  PROGRESS_EVENT,
  SUGGESTED_EVENT,
  SUPERVISOR_EVENT,
} from "./UpdatesPanel/useDesktopUpdate";
export type { DesktopUpdateView } from "./UpdatesPanel/view-types";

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
  const {
    view,
    setView,
    checking,
    installing,
    progress,
    error,
    setError,
    load,
    onCheck,
    onInstall,
    busy,
  } = useDesktopUpdate();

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
            <p role="alert" className="text-sm text-[var(--color-danger-text)]">
              {view.lastError.kind === "rollback"
                ? `The rollback to ${view.lastError.targetVersion} did not happen: `
                : `The update to ${view.lastError.targetVersion} did not install: `}
              {view.lastError.message}
            </p>
          )}
        </div>
      )}

      {view?.channel === "managed" && (
        <ManagedUpdates
          view={view}
          checking={checking}
          installing={installing}
          busy={busy}
          progress={progress}
          onCheck={onCheck}
          onInstall={onInstall}
          onError={setError}
          onChanged={() => {
            invoke<DesktopUpdateView>("desktop_update_status")
              .then(setView)
              .catch(() => undefined);
          }}
        />
      )}
    </section>
  );
}
