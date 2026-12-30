import type { Database } from "bun:sqlite";
import { DEFAULT_INCIDENT_CONFIG } from "../../config/incident-toml.ts";
import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import {
  configMap,
  HOUR,
  resolverFor,
  serviceConfig,
  T0,
} from "../../incident/__fixtures__/index-writers.ts";
import { createIncidentEngine, type IncidentEngine } from "../../incident/incident-engine.ts";
import { dispatchIncidentRpc, IncidentRpcError } from "../incident-rpc.ts";
import type { ClientKind } from "../server/client-kind.ts";

export const dbs: Database[] = [];

export const cfg = serviceConfig({ dataModels: [] }); // OR-S4-DATA: these read the general brief
export const resolver = resolverFor(cfg);
export const NOW = T0 + HOUR;

export function setup(): { db: Database; engine: IncidentEngine; calls: string[] } {
  const db = createMemoryIndexDb();
  dbs.push(db);
  const calls: string[] = [];
  const real = createIncidentEngine({
    db,
    now: () => NOW,
    emit: () => {},
    loadServiceConfigs: () => configMap(cfg),
    readConfig: () => ({ incident: DEFAULT_INCIDENT_CONFIG, pagerdutyP1Aliases: [] }),
    demo: false,
    logger: { warn: () => {} },
  });
  const engine: IncidentEngine = {
    ...real,
    assembleNow: (id, opts) => {
      calls.push(id);
      return real.assembleNow(id, opts);
    },
  };
  return { db, engine, calls };
}

export async function call(
  s: ReturnType<typeof setup>,
  method: string,
  params: unknown,
  kind: ClientKind = "cli",
  dependsOn: () => ReadonlyMap<string, readonly string[]> = () => new Map(),
): Promise<unknown> {
  const out = await dispatchIncidentRpc(
    method,
    params,
    { db: s.db, engine: s.engine, dependsOn },
    { kind },
  );
  if (out.kind === "miss") throw new Error(`miss ${method}`);
  return out.value;
}

export async function rpcError(p: Promise<unknown>): Promise<IncidentRpcError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(e instanceof IncidentRpcError))
    throw new Error(`expected IncidentRpcError, got ${String(e)}`);
  return e;
}

export type ListOut = {
  status: string;
  records: { id: string; triggerItemId: string; checkedAtMs: number }[];
  sources: { service: string; connected: boolean }[];
};
