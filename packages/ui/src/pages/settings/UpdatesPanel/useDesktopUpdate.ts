import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import { useIpcSubscription } from "../../../hooks/useIpcSubscription";
import { useShellValue } from "../../../hooks/useShellValue";
import type { DesktopUpdateView, Progress } from "./view-types";

export const PROGRESS_EVENT = "desktop-update://progress";
export const AVAILABLE_EVENT = "desktop-update://available";
/** The shell opened this panel because the update's gateway failed to start twice (slice 4c-3). */
export const SUGGESTED_EVENT = "desktop-rollback://suggested";
/** The supervisor's state: whether a rollback is offered depends on the gateway's health. */
export const SUPERVISOR_EVENT = "supervisor://state";

/** The shell's update state, kept current by its events, with checking and installing. */
export function useDesktopUpdate() {
  const {
    value: view,
    setValue: setView,
    error,
    setError,
    load,
  } = useShellValue<DesktopUpdateView>("desktop_update_status");
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);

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
  return {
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
  };
}
