import { useState } from "react";
import { safeText } from "../components/incidents/safe";
import { PendingUpdates } from "../components/PendingUpdates";
import { RegistryBrowse } from "../components/registry/RegistryBrowse";
import { useConfirm } from "../hooks/useConfirm";
import { useIpcQuery } from "../hooks/useIpcQuery";
import { createIpcClient } from "../ipc/client";
import type { ExtensionListResult, ExtensionSummary } from "../ipc/types";
import { useNimbusStore } from "../store";

interface ExtensionRowProps {
  ext: ExtensionSummary;
  disabled: boolean;
  onToggle: (ext: ExtensionSummary) => void;
  onRemove: (ext: ExtensionSummary) => void;
}

function ExtensionRow({ ext, disabled, onToggle, onRemove }: Readonly<ExtensionRowProps>) {
  return (
    <tr>
      <td className="py-2 px-3 font-mono text-sm">
        {ext.id}
        {ext.orphaned === true && (
          <span
            data-testid="orphaned-marker"
            className="ml-2 inline-block px-1.5 py-0.5 rounded text-xs bg-[var(--color-warning-bg)] text-[var(--color-warning-text)] font-sans"
          >
            installed only as a dependency; nothing needs it now
          </span>
        )}
      </td>
      <td className="py-2 px-3 text-sm">{ext.version}</td>
      <td className="py-2 px-3">
        <span
          data-testid="sandbox-badge"
          className="inline-block px-1.5 py-0.5 rounded text-xs bg-[var(--color-accent-bg)] text-[var(--color-accent)]"
        >
          Process isolation
        </span>
      </td>
      <td className="py-2 px-3">
        <input
          type="checkbox"
          aria-label={`${ext.id} enabled`}
          checked={ext.enabled === 1}
          disabled={disabled}
          onChange={() => onToggle(ext)}
        />
      </td>
      <td className="py-2 px-3">
        <button
          type="button"
          aria-label={`Remove extension ${ext.id}`}
          disabled={disabled}
          onClick={() => onRemove(ext)}
          className="text-[var(--color-danger-text)] text-sm disabled:opacity-40"
        >
          Remove
        </button>
      </td>
    </tr>
  );
}

export function Marketplace() {
  const connectionState = useNimbusStore((s) => s.connectionState);
  const offline = connectionState !== "connected";

  const { data, error, isLoading, refetch } = useIpcQuery<ExtensionListResult>(
    "extension.list",
    30_000,
  );

  const [actionInFlight, setActionInFlight] = useState<string | null>(null);
  const [orphanNotice, setOrphanNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const confirm = useConfirm();

  /** Messages describe the last action; the next one makes them stale. */
  function begin(id: string) {
    setOrphanNotice(null);
    setFailure(null);
    setActionInFlight(id);
  }

  function reportFailure(action: "Enable" | "Disable" | "Remove", id: string, reason: unknown) {
    const text = reason instanceof Error ? reason.message : String(reason);
    setFailure(`${action} of ${id} failed: ${safeText(text, 300)}`);
  }

  async function handleToggle(ext: ExtensionSummary) {
    if (actionInFlight) return;
    begin(ext.id);
    try {
      if (ext.enabled === 1) {
        await createIpcClient().extensionDisable(ext.id);
      } else {
        await createIpcClient().extensionEnable(ext.id);
      }
      refetch();
    } catch (err) {
      reportFailure(ext.enabled === 1 ? "Disable" : "Enable", ext.id, err);
    } finally {
      setActionInFlight(null);
    }
  }

  async function handleRemove(ext: ExtensionSummary) {
    const ok = await confirm({
      title: `Remove extension "${ext.id}"?`,
      description: "The extension is uninstalled. To have it again, install it again.",
      confirmLabel: "Remove",
    });
    if (!ok) return;
    begin(ext.id);
    try {
      const res = await createIpcClient().extensionRemove(ext.id);
      const orphans = Array.isArray(res?.orphanedDependencies)
        ? res.orphanedDependencies.filter((o): o is string => typeof o === "string")
        : [];
      setOrphanNotice(
        orphans.length === 0
          ? null
          : `Also installed only for ${ext.id}: ${orphans.join(", ")}. Remove them from the CLI with nimbus extension remove <id>.`,
      );
      refetch();
    } catch (err) {
      reportFailure("Remove", ext.id, err);
    } finally {
      setActionInFlight(null);
    }
  }

  return (
    <div className="p-6 flex flex-col gap-4">
      {orphanNotice !== null && (
        <div className="flex items-start gap-2">
          <output
            data-testid="orphan-notice"
            className="block text-sm text-[var(--color-warning-text)]"
          >
            {orphanNotice}
          </output>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => setOrphanNotice(null)}
            className="text-sm text-[var(--color-fg-muted)]"
          >
            Dismiss
          </button>
        </div>
      )}
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Extensions</h1>
        {/* The desktop never installs code (B1 chain C1): installing is a terminal act. */}
        <p data-testid="install-hint" className="text-xs text-[var(--color-fg-muted)]">
          To install from a folder: nimbus extension install &lt;path&gt;
        </p>
      </div>

      {isLoading && <p className="text-[var(--color-fg-muted)] text-sm">Loading…</p>}
      {error && <p className="text-[var(--color-danger-text)] text-sm">{error}</p>}

      {failure !== null && (
        <p role="alert" className="text-[var(--color-danger-text)] text-sm">
          {failure}
        </p>
      )}

      <PendingUpdates offline={offline} />

      {data && (
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b text-sm text-[var(--color-fg-muted)]">
              <th className="py-2 px-3">ID</th>
              <th className="py-2 px-3">Version</th>
              <th className="py-2 px-3">Sandbox</th>
              <th className="py-2 px-3">Enabled</th>
              <th className="py-2 px-3" />
            </tr>
          </thead>
          <tbody>
            {data.extensions.map((ext) => (
              <ExtensionRow
                key={ext.id}
                ext={ext}
                disabled={offline || actionInFlight !== null}
                onToggle={handleToggle}
                onRemove={handleRemove}
              />
            ))}
          </tbody>
        </table>
      )}

      <RegistryBrowse offline={offline} />
      {confirm.modal}
    </div>
  );
}
