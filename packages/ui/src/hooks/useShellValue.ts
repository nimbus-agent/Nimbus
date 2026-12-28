import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";

/** A value read from the desktop shell on mount; `load` reads it again. */
export function useShellValue<T>(command: string) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setValue(await invoke<T>(command));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }, [command]);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  return { value, setValue, error, setError, load };
}
