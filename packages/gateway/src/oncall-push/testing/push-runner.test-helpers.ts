import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { DEFAULT_INCIDENT_CONFIG } from "../../config/incident-toml.ts";
import { DEFAULT_ONCALL_PUSH_CONFIG } from "../../config/oncall-push-toml.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../../connectors/connector-sync-test-helpers.ts";
import { syncPagerdutyIncidentItems } from "../../connectors/pagerduty-sync.ts";
import {
  configMap,
  resolverFor,
  serviceConfig,
} from "../../incident/__fixtures__/index-writers.ts";
import { createIncidentEngine } from "../../incident/incident-engine.ts";
import { findPersonByCanonicalEmail } from "../../people/person-store.ts";
import type { PushRecords } from "../push-runner.ts";
import { createOncallPushRunner, type PushDelivery } from "../push-runner.ts";
import { PushStore } from "../push-store.ts";

export const ME = "me@acme.example";
export const T0 = Date.parse("2026-10-02T12:00:00.000Z");
export const HOUR = 3_600_000;
export const cfg = serviceConfig({ serviceId: "payments", pagerdutyServices: ["PSVC"] });
export const resolver = resolverFor(cfg);

export const failingRecords = (message = "boom"): PushRecords => ({
  assembleNow: async () => {
    throw new Error(message);
  },
});

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupPushRunnerTests() {
  let db: Database;

  let store: PushStore;

  let personId: string;

  let engineCalls: string[];

  function seedIncident(id: string, over: { priority?: string } = {}): void {
    const ctx = syncTestContext(db, createStubVault({ "pagerduty.api_token": "tok" }), "pagerduty");
    syncPagerdutyIncidentItems(
      ctx,
      [
        {
          id,
          status: "triggered",
          title: `inc ${id}`,
          priority: { name: over.priority ?? "P1" },
          created_at: new Date(T0).toISOString(),
          updated_at: new Date(T0).toISOString(),
          service: { id: "PSVC" },
          assignments: [{ assignee: { id: "U1", type: "user", email: ME } }],
        },
      ],
      new Date(T0 - 86_400_000).toISOString(),
      T0,
      new Map(),
    );
  }

  function realRecords(now: () => number = () => T0): PushRecords {
    const engine = createIncidentEngine({
      db,
      now,
      emit: () => {},
      loadServiceConfigs: () => configMap(cfg),
      readConfig: () => ({ incident: DEFAULT_INCIDENT_CONFIG, pagerdutyP1Aliases: [] }),
      demo: false,
      logger: { warn: () => {} },
    });
    return {
      assembleNow: (id) => {
        engineCalls.push(id);
        return engine.assembleNow(id);
      },
    };
  }

  beforeEach(() => {
    db = createMemoryIndexDb();
    store = new PushStore(db);
    store.reconcileEnabledState(true, T0 - 60_000);
    engineCalls = [];
    seedIncident("PA");
    const me = findPersonByCanonicalEmail(db, ME);
    if (me === null) throw new Error("fixture: no person");
    personId = me.id;
  });

  afterEach(() => db.close());

  function makeRunner(over: Partial<Parameters<typeof createOncallPushRunner>[0]> = {}) {
    const delivered: PushDelivery[] = [];
    const runner = createOncallPushRunner({
      db,
      store,
      config: DEFAULT_ONCALL_PUSH_CONFIG,
      isEnabled: () => true,
      pagerdutyAliases: [],
      resolveSelf: async () => personId,
      deliver: async (items) => {
        delivered.push(...items);
      },
      records: realRecords(),
      serviceConfig: (id) => (id === "payments" ? cfg : undefined),
      dependsOn: () => new Map(),
      now: () => T0,
      ...over,
    });
    return { runner, delivered };
  }

  return {
    get db() {
      return db;
    },
    get store() {
      return store;
    },
    get personId() {
      return personId;
    },
    get engineCalls() {
      return engineCalls;
    },
    seedIncident,
    realRecords,
    makeRunner,
  };
}
