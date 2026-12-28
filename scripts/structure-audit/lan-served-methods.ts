import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The `federation.*` methods a gateway SERVES: every key of the handler map in `ipc/federation-rpc.ts`,
 * plus the ones `federation/federation-server.ts` answers before the map (`method === "federation.x"`,
 * today `federation.freeBusy`, I17 (b)). `audit:status-drift` derives the LAN-admitted set from this.
 */
export function servedFederationMethods(handlerMapSource: string, serverSource: string): string[] {
  const keys = [...handlerMapSource.matchAll(/^\s*"(federation\.[A-Za-z]+)"\s*:/gm)];
  const direct = [...serverSource.matchAll(/method === "(federation\.[A-Za-z]+)"/g)];
  return [...new Set([...keys, ...direct].map((m) => m[1] as string))];
}

/**
 * `ipc/federation-rpc.ts` together with the modules it imports from its own folder: a handler key in
 * one of them is served as much as one written in the facade.
 */
export function wholeFederationRpc(repoRoot: string, facade: string): string {
  const parts = [...facade.matchAll(/from "\.\/(federation-rpc\/[^"]+\.ts)"/g)].map((m) =>
    readFileSync(join(repoRoot, "packages/gateway/src/ipc", m[1] as string), "utf8"),
  );
  return [facade, ...parts].join("\n");
}
