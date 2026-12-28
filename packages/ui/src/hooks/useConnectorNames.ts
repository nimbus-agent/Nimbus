import { useMemo } from "react";
import { connectorNames } from "../lib/catalog-names";
import { useRolePacks } from "./useRolePacks";

/** `service id → display name` from the app's one `catalog.list`; empty until it has answered. */
export function useConnectorNames(): ReadonlyMap<string, string> {
  const { catalog } = useRolePacks();
  return useMemo(() => connectorNames(catalog), [catalog]);
}
