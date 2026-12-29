/** The federation subcommands (discovery, pairing, namespaces, queries) and the merged audit table. */

import { askPerson } from "./ask-person.ts";
import { respondToConsent } from "./consent.ts";
import type { TeamCommand, TeamRpcClient } from "./types.ts";

interface MergedAuditRow {
  peerId?: unknown;
  actionType?: unknown;
  hitlStatus?: unknown;
  hash?: unknown;
  timestamp?: unknown;
}

/** Audit rows arrive as untyped JSON — render only primitive cells, never "[object Object]". */
function cellText(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

/** Renders the merged team-audit timeline as a fixed-width table (timestamp, peer, action, hitl, hash). */
export function renderAuditTable(entries: MergedAuditRow[]): string {
  const header = ["TIMESTAMP", "PEER", "ACTION", "HITL", "HASH"];
  const rows = entries.map((e) => [
    typeof e.timestamp === "number" ? new Date(e.timestamp).toISOString() : cellText(e.timestamp),
    cellText(e.peerId),
    cellText(e.actionType),
    cellText(e.hitlStatus),
    cellText(e.hash).slice(0, 12),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fmt = (cols: string[]): string => cols.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ");
  return [fmt(header), ...rows.map(fmt)].join("\n");
}

/**
 * Executes the federation subcommands — everything except the team-vault subset handled by
 * {@link runTeamVaultRpc} and the long-lived `listen` loop — over an injected IPC client. Exported
 * so tests can drive each branch with a fake client without a live gateway.
 */
export async function runTeamFederationRpc(client: TeamRpcClient, cmd: TeamCommand): Promise<void> {
  switch (cmd.kind) {
    case "discover": {
      const r = await client.call<{ peers: unknown[] }>("federation.discover", {});
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "namespacePublish": {
      const r = await client.call<unknown>("federation.namespace.publish", {
        name: cmd.name,
        filters: cmd.filters,
      });
      process.stdout.write(`Published ${cmd.name}\n${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "namespaceGrant": {
      await client.call<unknown>("federation.namespace.grant", {
        namespace: cmd.namespace,
        peerId: cmd.peerId,
        role: cmd.role,
        standingConsent: cmd.standing,
      });
      process.stdout.write(`Granted ${cmd.role} on ${cmd.namespace} to ${cmd.peerId}\n`);
      break;
    }
    case "namespaceRevoke": {
      await client.call<unknown>("federation.namespace.revoke", {
        namespace: cmd.namespace,
        peerId: cmd.peerId,
      });
      process.stdout.write(`Revoked ${cmd.peerId} from ${cmd.namespace}\n`);
      break;
    }
    case "query": {
      const params = { peerId: cmd.peerId, namespace: cmd.namespace, purpose: cmd.purpose };
      const r = await askPerson(() => client.call<unknown>("federation.ask", params));
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "whoKnows": {
      const r = await client.call<unknown>("federation.askExpertise", {
        peerId: cmd.peerId,
        query: cmd.query,
        purpose: "who-knows",
      });
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "pair": {
      const r = await client.call<unknown>("federation.pair", {
        host: cmd.host,
        ...(cmd.port === undefined ? {} : { port: cmd.port }),
        code: cmd.code,
      });
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "consent":
      await respondToConsent(client, cmd.requestId, cmd.approved);
      break;
    case "audit": {
      const r = await client.call<{ entries: MergedAuditRow[] }>("team.auditMerged", {
        namespace: cmd.namespace,
        purpose: cmd.purpose,
        sinceMs: cmd.sinceMs,
      });
      const entries = Array.isArray(r.entries) ? r.entries : [];
      if (entries.length === 0) {
        process.stdout.write("No federation-audit entries across the team.\n");
      } else {
        process.stdout.write(`${renderAuditTable(entries)}\n`);
      }
      break;
    }
  }
}
