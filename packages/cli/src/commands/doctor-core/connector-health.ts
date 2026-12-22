/** `nimbus doctor` lines for connector health. */

type ConnectorHealthRow = {
  connectorId?: unknown;
  state?: unknown;
};

export function worstHealthSeverity(rows: ConnectorHealthRow[]): "ok" | "warn" | "fail" {
  let worst: "ok" | "warn" | "fail" = "ok";
  for (const r of rows) {
    const st = typeof r.state === "string" ? r.state : "";
    if (st === "unauthenticated" || st === "error") {
      worst = "fail";
    } else if (st === "degraded" || st === "rate_limited") {
      if (worst === "ok") {
        worst = "warn";
      }
    }
  }
  return worst;
}

export function healthStateMark(st: string): string {
  if (st === "healthy" || st === "paused") {
    return "[ok]";
  }
  if (st === "unauthenticated" || st === "error") {
    return "[fail]";
  }
  return "[warn]";
}

export function doctorPrintHealthFromSnapshot(snap: { connectorHealth?: unknown }): number {
  const healthRaw = snap.connectorHealth;
  const health: ConnectorHealthRow[] = Array.isArray(healthRaw)
    ? (healthRaw as ConnectorHealthRow[])
    : [];
  if (health.length === 0) {
    console.log("[warn] Connectors: none registered.");
    return 1;
  }
  console.log("Connector health:");
  for (const h of health) {
    const id = typeof h.connectorId === "string" ? h.connectorId : "?";
    const st = typeof h.state === "string" ? h.state : "?";
    const mark = healthStateMark(st);
    console.log(`  ${mark} ${id}: ${st}`);
  }
  const sev = worstHealthSeverity(health);
  return sev === "ok" ? 0 : 1;
}
