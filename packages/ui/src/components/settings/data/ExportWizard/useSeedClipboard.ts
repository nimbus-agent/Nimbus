import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DataExportResult } from "../../../../ipc/types";

/**
 * Copying the recovery seed: the clipboard is cleared again after 30 seconds, and at once when the
 * wizard goes away while the seed is still on it.
 */
export function useSeedClipboard(result: DataExportResult | null) {
  const [countdownMs, setCountdownMs] = useState<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipboardActiveRef = useRef(false);

  const cancelCountdown = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearInterval(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (clearTimerRef.current !== null) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    clipboardActiveRef.current = false;
    setCountdownMs(null);
  }, []);

  useEffect(() => {
    return () => {
      if (clipboardActiveRef.current) {
        Promise.resolve(writeText("")).catch(() => undefined);
      }
      cancelCountdown();
    };
  }, [cancelCountdown]);

  const onCopySeed = useCallback(async () => {
    if (result === null) return;
    await writeText(result.recoverySeed);
    cancelCountdown();
    clipboardActiveRef.current = true;
    setCountdownMs(30_000);
    copyTimerRef.current = setInterval(() => {
      setCountdownMs((ms) => (ms === null ? null : Math.max(0, ms - 1000)));
    }, 1000);
    clearTimerRef.current = setTimeout(() => {
      Promise.resolve(writeText("")).catch(() => undefined);
      cancelCountdown();
    }, 30_000);
  }, [result, cancelCountdown]);

  return { countdownMs, onCopySeed };
}
