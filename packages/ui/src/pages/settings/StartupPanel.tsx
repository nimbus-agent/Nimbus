import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { PanelError } from "../../components/settings/PanelError";
import { PanelHeader } from "../../components/settings/PanelHeader";

export function StartupPanel() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setEnabled(await invoke<boolean>("autostart_get"));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const onToggle = async (next: boolean) => {
    setBusy(true);
    try {
      // Show what the login item really is afterwards, not what was asked for.
      setEnabled(await invoke<boolean>("autostart_set", { enabled: next }));
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="p-6 space-y-6">
      <PanelHeader
        title="Startup"
        description="Nimbus can start when you log in and run in the tray, so approvals and briefs reach you without opening it."
      />
      {error !== null && <PanelError message={`Startup error: ${error}`} onRetry={load} />}
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={enabled === true}
          disabled={enabled === null || busy}
          onChange={(e) => {
            onToggle(e.target.checked).catch(() => undefined);
          }}
        />
        <span>Start Nimbus at login</span>
      </label>
    </section>
  );
}
