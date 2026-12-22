import { useEffect, useState } from "react";

/**
 * Loads once per `key`. A reply that arrives after the key changed or the component unmounted is
 * dropped. `load` must be a stable function (declare it at module level).
 */
export function useKeyedLoad<T>(
  key: string,
  load: (key: string) => Promise<T>,
): { data: T | null; error: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    load(key)
      .then((res) => {
        if (!cancelled) setData(() => res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [key, load]);

  return { data, error };
}
