import type { Database } from "bun:sqlite";
import { DEFAULT_INCIDENT_CONFIG, type NimbusIncidentToml } from "../../config/incident-toml.ts";
import { configMap, resolverFor, serviceConfig, T0 } from "../__fixtures__/index-writers.ts";
import {
  createIncidentEngine,
  type IncidentAssembledPayload,
  type IncidentEngineDeps,
} from "../incident-engine.ts";
import { listRecords } from "../incident-store.ts";

export const DAY = 86_400_000;
export const NOW = T0 + 30 * DAY;
const cfg = serviceConfig();
const other = serviceConfig({
  serviceId: "checkout",
  repos: [{ provider: "github", providerId: "acme/checkout" }],
  pagerdutyServices: ["PSVC2"],
  jsmAlertTags: ["checkout"],
  sentryProjects: ["checkout-api"],
  dataModels: [],
});
export const resolver = resolverFor(cfg, other);

type Harness = {
  readonly engine: ReturnType<typeof createIncidentEngine>;
  readonly emitted: IncidentAssembledPayload[];
  readonly configLoads: { n: number };
  readonly passes: { n: number };
  incident: NimbusIncidentToml;
};

export function harness(d: Database, over: Partial<IncidentEngineDeps> = {}): Harness {
  const emitted: IncidentAssembledPayload[] = [];
  const configLoads = { n: 0 };
  const passes = { n: 0 };
  const h: Harness = {
    emitted,
    configLoads,
    passes,
    incident: DEFAULT_INCIDENT_CONFIG,
    engine: undefined as never,
  };
  const deps: IncidentEngineDeps = {
    db: d,
    now: () => NOW,
    emit: (p) => emitted.push(p),
    loadServiceConfigs: () => {
      configLoads.n += 1;
      return configMap(cfg, other);
    },
    readConfig: () => {
      passes.n += 1;
      return { incident: h.incident, pagerdutyP1Aliases: [] };
    },
    demo: false,
    logger: { warn: () => {} },
    yieldToEventLoop: async () => {},
    ...over,
  };
  (h as { engine: Harness["engine"] }).engine = createIncidentEngine(deps);
  return h;
}

export const recent = (n: number): number => NOW - n * 60_000;
export const ids = (d: Database): string[] =>
  listRecords(d, { limit: 500 })
    .map((r) => r.trigger_item_id)
    .sort();
