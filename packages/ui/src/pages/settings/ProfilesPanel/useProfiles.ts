import { useCallback, useEffect, useRef, useState } from "react";
import { useConfirm } from "../../../hooks/useConfirm";
import { createIpcClient } from "../../../ipc/client";
import { refreshProfileList } from "../../../lib/profile-list";
import { useNimbusStore } from "../../../store";

/** The base `nimbus.toml`, which `profile.list` does not list: no named profile is active. */
export const DEFAULT_PROFILE = "default";

/** The profile list, re-read on reconnect, and creating, switching and deleting a profile. */
export function useProfiles() {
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

  return {
    profiles,
    active,
    actionInFlight,
    listLoaded,
    fetchError,
    switchNotice,
    switchError,
    createOpen,
    setCreateOpen,
    newName,
    setNewName,
    confirm,
    offline,
    writeDisabled,
    refresh,
    onCreate,
    onSwitch,
    onDelete,
  };
}
