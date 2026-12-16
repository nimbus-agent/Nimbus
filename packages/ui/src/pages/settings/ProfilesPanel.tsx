import { useCallback, useEffect, useRef, useState } from "react";
import { PanelError } from "../../components/settings/PanelError";
import { PanelHeader } from "../../components/settings/PanelHeader";
import { StaleChip } from "../../components/settings/StaleChip";
import { useConfirm } from "../../hooks/useConfirm";
import { createIpcClient } from "../../ipc/client";
import type { ProfileSummary } from "../../ipc/types";
import { refreshProfileList } from "../../lib/profile-list";
import { switchNoticeText } from "../../lib/profile-switch";
import { useNimbusStore } from "../../store";

/** The base `nimbus.toml`, which `profile.list` does not list: no named profile is active. */
const DEFAULT_PROFILE = "default";

export function ProfilesPanel() {
  const profiles = useNimbusStore((s) => s.profiles);
  const active = useNimbusStore((s) => s.active);
  const actionInFlight = useNimbusStore((s) => s.actionInFlight);
  const connectionState = useNimbusStore((s) => s.connectionState);
  // `active: null` means the default profile only once a list has loaded; before that it is unknown.
  const listLoaded = useNimbusStore((s) => s.lastFetchAt !== null);
  const setProfileActionInFlight = useNimbusStore((s) => s.setProfileActionInFlight);
  const [fetchError, setFetchError] = useState<string | null>(null);
  // The last switch's outcome lives in the store: RootLayout records the shell's
  // `profile://switched` in every window, so it survives leaving this page (slice 5b).
  const switchNotice = useNimbusStore((s) => s.switchNotice);
  const setSwitchNotice = useNimbusStore((s) => s.setSwitchNotice);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const confirm = useConfirm();

  const offline = connectionState === "disconnected";
  const writeDisabled = offline || actionInFlight;

  const refresh = useCallback(async () => {
    try {
      await refreshProfileList();
      setFetchError(null);
    } catch (e) {
      setFetchError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    refresh().catch(() => undefined);
  }, [refresh]);

  // A restarted gateway (or any reconnect) may name another active profile: read it again.
  const wasConnected = useRef(connectionState === "connected");
  useEffect(() => {
    const connected = connectionState === "connected";
    if (connected && !wasConnected.current) refresh().catch(() => undefined);
    wasConnected.current = connected;
  }, [connectionState, refresh]);

  const onCreate = useCallback(async () => {
    if (newName.trim() === "") return;
    setProfileActionInFlight(true);
    try {
      await createIpcClient().profileCreate(newName.trim());
      setCreateOpen(false);
      setNewName("");
      await refresh();
    } finally {
      setProfileActionInFlight(false);
    }
  }, [newName, refresh, setProfileActionInFlight]);

  const onSwitch = useCallback(
    async (name: string) => {
      if (!listLoaded || name === (active ?? DEFAULT_PROFILE)) return;
      setProfileActionInFlight(true);
      setSwitchNotice(null);
      setSwitchError(null);
      // The shell's event for THIS switch, read fresh (the gateway notifies before it answers).
      const told = () => {
        const n = useNimbusStore.getState().switchNotice;
        return n !== null && n.name === name ? n : null;
      };
      try {
        await createIpcClient().profileSwitch(name);
        // Switching only updates the on-disk marker: the profile takes effect when the gateway
        // next starts, which the shell does itself for its own gateway (`profile://switched`).
        if (told() === null) setSwitchNotice({ name, restart: "set" });
        // Re-read the list as onCreate/onDelete do, unless the gateway is restarting: the
        // reconnect re-reads it.
        if (told()?.restart !== "now") await refresh();
      } catch (e) {
        // A restart can close the connection before the reply arrives: the switch happened.
        if (told() === null) setSwitchError((e as Error).message);
      } finally {
        setProfileActionInFlight(false);
      }
    },
    [active, listLoaded, refresh, setProfileActionInFlight, setSwitchNotice],
  );

  const onDelete = useCallback(
    async (name: string) => {
      const ok = await confirm({
        title: `Delete profile "${name}"`,
        description: `This cannot be undone. Type "${name}" to confirm.`,
        expectedText: name,
        confirmLabel: "Delete",
      });
      if (!ok) return;
      setProfileActionInFlight(true);
      try {
        await createIpcClient().profileDelete(name);
        await refresh();
      } finally {
        setProfileActionInFlight(false);
      }
    },
    [confirm, refresh, setProfileActionInFlight],
  );

  return (
    <section className="p-6 space-y-6">
      <PanelHeader
        title="Profiles"
        description="Named configurations — switch to change which Vault namespace Nimbus reads from."
        livePill={offline ? <StaleChip /> : undefined}
      />
      {fetchError !== null && (
        <PanelError message={`Failed to load profiles: ${fetchError}`} onRetry={refresh} />
      )}
      {switchError !== null && <PanelError message={`Failed to switch profile: ${switchError}`} />}
      {switchNotice !== null && (
        <output
          data-testid="profile-switch-notice"
          className="block p-3 text-sm rounded-md border border-[var(--color-border)] bg-[var(--color-bg-subtle)]"
        >
          {switchNoticeText(switchNotice)}
        </output>
      )}
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          disabled={writeDisabled}
          className="px-3 py-1 rounded border border-[var(--color-border)] disabled:opacity-50"
        >
          Create…
        </button>
      </div>
      <ul className="divide-y divide-[var(--color-border)] border border-[var(--color-border)] rounded-md">
        {/* The base `nimbus.toml`: active when no named profile is, and never deletable. The
            2026-12-12 Windows smoke pass found no way back to it from the app. */}
        <li data-testid="profile-row" className="flex items-center justify-between px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="font-medium">{DEFAULT_PROFILE}</span>
            <span className="text-xs text-[var(--color-fg-muted)]">nimbus.toml</span>
            {listLoaded && active === null && (
              <span className="text-xs rounded-full px-2 py-0.5 bg-[var(--color-accent-bg)] text-[var(--color-accent)]">
                active
              </span>
            )}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              aria-label={`Switch to ${DEFAULT_PROFILE}`}
              onClick={() => onSwitch(DEFAULT_PROFILE)}
              disabled={writeDisabled || !listLoaded || active === null}
              className="px-2 py-1 text-sm rounded border border-[var(--color-border)] disabled:opacity-50"
            >
              Switch
            </button>
          </div>
        </li>
        {profiles.map((p: ProfileSummary) => (
          <li
            key={p.name}
            data-testid="profile-row"
            className="flex items-center justify-between px-4 py-3"
          >
            <div className="flex items-center gap-2">
              <span className="font-medium">{p.name}</span>
              {p.name === active && (
                <span className="text-xs rounded-full px-2 py-0.5 bg-[var(--color-accent-bg)] text-[var(--color-accent)]">
                  active
                </span>
              )}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                aria-label={`Switch to ${p.name}`}
                onClick={() => onSwitch(p.name)}
                disabled={writeDisabled || p.name === active}
                className="px-2 py-1 text-sm rounded border border-[var(--color-border)] disabled:opacity-50"
              >
                Switch
              </button>
              <button
                type="button"
                aria-label={`Delete ${p.name}`}
                onClick={() => onDelete(p.name)}
                disabled={writeDisabled || p.name === active}
                className="px-2 py-1 text-sm rounded border border-[var(--color-danger-border)] text-[var(--color-danger-text)] disabled:opacity-50"
              >
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>

      {createOpen && (
        <dialog
          open
          aria-label="Create profile"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 border-0 max-w-none max-h-none w-full h-full m-0"
        >
          <div className="bg-[var(--color-bg)] rounded-md p-6 w-[420px] border border-[var(--color-border)]">
            <h3 className="text-lg font-semibold mb-2">Create profile</h3>
            <label className="text-sm block mb-2" htmlFor="new-profile-name">
              Profile name
            </label>
            <input
              id="new-profile-name"
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              className="w-full px-3 py-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-subtle)] mb-4"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setCreateOpen(false);
                  setNewName("");
                }}
                className="px-3 py-1 rounded border border-[var(--color-border)]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={onCreate}
                disabled={newName.trim() === "" || actionInFlight}
                className="px-3 py-1 rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
              >
                Create
              </button>
            </div>
          </div>
        </dialog>
      )}
      {confirm.modal}
    </section>
  );
}
