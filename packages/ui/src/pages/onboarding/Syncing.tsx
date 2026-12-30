import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { SyncingNow } from "../../components/connectors/SyncingNow";
import { useConnectorNames } from "../../hooks/useConnectorNames";
import { useIpcQuery } from "../../hooks/useIpcQuery";
import { createIpcClient } from "../../ipc/client";
import { diagConnectorCount, diagItemCount } from "../../ipc/gateway-replies";
import { runningSyncs } from "../../ipc/sync-progress";
import type { DiagSnapshot } from "../../ipc/types";

export function Syncing() {
  const navigate = useNavigate();
  const [snap, setSnap] = useState<DiagSnapshot | null>(null);
  const [lastUpdate, setLastUpdate] = useState<number>(Date.now());
  const autoCompleted = useRef(false);
  const names = useConnectorNames();
  const { data: statusRows } = useIpcQuery<unknown>("connector.listStatus", 5000);

  useEffect(() => {
    const client = createIpcClient();
    const tick = async () => {
      try {
        const s = await client.call<DiagSnapshot>("diag.snapshot");
        setSnap(s);
        setLastUpdate(Date.now());
      } catch {
        /* leave counters stale until reconnect */
      }
    };
    void tick();
    const iv = setInterval(tick, 5000);

    const autoComplete = async () => {
      if (autoCompleted.current) return;
      autoCompleted.current = true;
      try {
        await client.call("db.setMeta", {
          key: "onboarding_completed",
          value: new Date().toISOString(),
        });
      } catch {
        /* swallow */
      }
    };

    const onVis = () => {
      if (document.visibilityState === "hidden") void autoComplete();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(iv);
      document.removeEventListener("visibilitychange", onVis);
      void autoComplete();
    };
  }, []);

  const onOpenDashboard = async () => {
    autoCompleted.current = true;
    await createIpcClient().call("db.setMeta", {
      key: "onboarding_completed",
      value: new Date().toISOString(),
    });
    await navigate("/", { replace: true });
  };

  const ageSeconds = Math.floor((Date.now() - lastUpdate) / 1000);

  return (
    <div>
      <div
        style={{
          fontSize: 11,
          textTransform: "uppercase",
          letterSpacing: 1.5,
          color: "var(--color-fg-muted)",
          marginBottom: 6,
        }}
      >
        Syncing
      </div>
      <h2 style={{ marginTop: 0 }}>You're set up</h2>
      <p style={{ color: "var(--color-fg-muted)" }}>
        Nimbus is indexing your data. You can close this window — it'll keep syncing in the
        background.
      </p>
      <div
        style={{
          marginTop: 22,
          padding: "16px 20px",
          border: "1px solid var(--color-ok)",
          borderRadius: "var(--radius-md)",
          background: "rgba(82, 196, 26, 0.08)",
        }}
      >
        <div style={{ display: "flex", gap: 24, fontSize: 13 }}>
          <span>
            <strong>{diagItemCount(snap)}</strong> items indexed
          </span>
          <span>
            <strong>{diagConnectorCount(snap)}</strong> connectors syncing
          </span>
          <span>
            Updated <strong>{ageSeconds}s ago</strong>
          </span>
        </div>
      </div>
      <div style={{ marginTop: 16 }}>
        <SyncingNow syncs={runningSyncs(statusRows, Date.now())} names={names} />
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 32 }}>
        <button
          type="button"
          onClick={onOpenDashboard}
          style={{
            padding: "8px 20px",
            borderRadius: "var(--radius-md)",
            background: "var(--color-accent)",
            color: "var(--color-accent-fg)",
            border: "1px solid var(--color-accent)",
            cursor: "pointer",
          }}
        >
          Open Dashboard →
        </button>
      </div>
    </div>
  );
}
