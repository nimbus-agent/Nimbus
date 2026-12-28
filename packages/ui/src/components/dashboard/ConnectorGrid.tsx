import { invoke } from "@tauri-apps/api/core";
import { type ReactNode, useCallback, useEffect } from "react";
import { Link } from "react-router";
import { useIpcQuery } from "../../hooks/useIpcQuery";
import { useIpcSubscription } from "../../hooks/useIpcSubscription";
import { toConnectorStatuses } from "../../ipc/connector-status";
import type { ConnectorStatus } from "../../ipc/types";
import { trayConnectorsMenu } from "../../lib/tray-connectors-menu";
import { useNimbusStore } from "../../store";
import { ConnectorTile } from "./ConnectorTile";

interface HealthChangedPayload {
  readonly name: string;
  readonly health: ConnectorStatus["health"];
  readonly degradationReason?: string;
}

export function ConnectorGrid(): ReactNode {
  const setConnectors = useNimbusStore((s) => s.setConnectors);
  const patchConnector = useNimbusStore((s) => s.patchConnector);
  const connectors = useNimbusStore((s) => s.connectors);
  const highlight = useNimbusStore((s) => s.highlightConnector);
  const recomputeAggregate = useNimbusStore((s) => s.recomputeAggregate);
  const setConnectorsMenu = useNimbusStore((s) => s.setConnectorsMenu);

  const { data } = useIpcQuery<unknown>("connector.listStatus", 30_000);
  useEffect(() => {
    if (data !== null) setConnectors(toConnectorStatuses(data));
  }, [data, setConnectors]);

  useEffect(() => {
    recomputeAggregate(connectors);
    const items = trayConnectorsMenu(connectors);
    setConnectorsMenu(items);
    invoke("set_connectors_menu", { items }).catch(() => undefined);
  }, [connectors, recomputeAggregate, setConnectorsMenu]);

  const onHealth = useCallback(
    (payload: HealthChangedPayload) => {
      // ALWAYS set `degradationReason` (to the payload's value OR `undefined`), never merely omit
      // it. `patchConnector` merges via `{ ...x, ...patch }` — omitting the key on a `degraded ->
      // healthy` recovery would leave the OLD amber reason on the row, rendered under the now-
      // healthy tile, until the next 30s poll happens to send a full row without it.
      patchConnector(payload.name, {
        health: payload.health,
        degradationReason: payload.degradationReason,
      });
    },
    [patchConnector],
  );
  useIpcSubscription<HealthChangedPayload>("connector://health-changed", onHealth);

  // The gateway lists every connector it has, so "nothing set up" is rarely an empty list.
  const noneSetUp = connectors.every((c) => c.health === "not_configured");

  return (
    <section aria-label="Connectors" className="flex flex-col gap-3">
      {noneSetUp && (
        <p className="text-[var(--color-fg-muted)] text-sm">
          No connectors configured.{" "}
          <Link to="/onboarding" className="underline">
            Open onboarding
          </Link>
          .
        </p>
      )}
      {connectors.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
          {connectors.map((c) => (
            <ConnectorTile key={c.name} status={c} highlighted={c.name === highlight} />
          ))}
        </div>
      )}
    </section>
  );
}
