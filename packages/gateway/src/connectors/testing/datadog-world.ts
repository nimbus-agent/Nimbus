// A Datadog that answers in the process as its API reference says, and a sync that asks it. Test support only.

import type { Database } from "bun:sqlite";
import type { SyncContext, SyncResult } from "../../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../connector-sync-test-helpers.ts";
import { createDatadogSyncable } from "../datadog-sync.ts";
import { type StoredItem, storedAlerts, t } from "./prometheus-world.ts";

export const DATADOG = "https://api.datadoghq.com";
export const MONITORS_PATH = "/api/v1/monitor";
export const API_KEY = "dd-test-api-key";
export const APP_KEY = "dd-test-app-key";

export type DatadogMonitorFixture = {
  readonly id: number;
  readonly name: string;
  readonly tags?: readonly string[];
  readonly priority?: number;
  /** The groups that alert: name to the minute they began, or null when Datadog does not say. */
  readonly alerting?: Readonly<Record<string, number | null>> | undefined;
  /** The groups in a downtime. */
  readonly muted?: readonly string[];
};

export class DatadogWorld {
  now = t(0);
  monitors: DatadogMonitorFixture[] = [];
  readonly asked: URL[] = [];
  readonly secrets: string[] = [];
  readonly db: Database = createMemoryIndexDb();
  cursor: string | null = null;
  readonly limited: string[] = [];
  readonly warned: unknown[] = [];
  /** Answers instead of the server when it returns a response. */
  override: (url: URL) => Response | undefined = () => undefined;
  readonly #ctx: SyncContext;

  constructor() {
    const vault = createStubVault({ "datadog.api_key": API_KEY, "datadog.app_key": APP_KEY });
    this.#ctx = syncTestContext(this.db, vault, "datadog");
    // The real limiter would make a test wait for its next request.
    this.#ctx.rateLimiter.acquire = async (service) => {
      this.limited.push(service);
    };
    this.#ctx.logger.warn = ((...args: unknown[]) => {
      this.warned.push(args);
    }) as SyncContext["logger"]["warn"];
  }

  readonly fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    this.asked.push(u);
    const h = new Headers(init?.headers);
    this.secrets.push(`${String(h.get("dd-api-key"))} ${String(h.get("dd-application-key"))}`);
    const headers = { date: new Date(this.now).toUTCString() };
    const answer = u.pathname === MONITORS_PATH ? this.#page(u) : this.#downtimes(u);
    return this.override(u) ?? Response.json(answer, { headers });
  };

  async run(nowMin: number): Promise<SyncResult> {
    this.now = t(nowMin);
    const syncable = createDatadogSyncable({
      ensureDatadogMcpRunning: async () => {},
      fetchImpl: this.fetch,
    });
    const result = await syncable.sync(this.#ctx, this.cursor);
    this.cursor = result.cursor;
    return result;
  }

  alerts(): StoredItem[] {
    return storedAlerts(this.db, "datadog");
  }

  monitorItems(): number {
    return this.db.query("SELECT 1 FROM item WHERE type = 'monitor'").all().length;
  }

  #page(u: URL): unknown {
    const size = Number(u.searchParams.get("page_size"));
    const from = Number(u.searchParams.get("page")) * size;
    return this.monitors.slice(from, from + size).map((m) => ({
      id: m.id,
      name: m.name,
      type: "query alert",
      query: "avg(last_5m):sum:errors{*} by {service} > 5",
      multi: true,
      tags: m.tags ?? [],
      priority: m.priority ?? null,
      overall_state: m.alerting === undefined ? "OK" : "Alert",
      state: {
        groups: Object.fromEntries(
          Object.entries(m.alerting ?? {}).map(([name, from]) => [
            name,
            {
              name,
              status: "Alert",
              ...(from === null ? {} : { last_triggered_ts: t(from) / 1000 }),
            },
          ]),
        ),
      },
    }));
  }

  #downtimes(u: URL): unknown {
    const id = Number(u.pathname.split("/")[4]);
    const groups = this.monitors.find((m) => m.id === id)?.muted;
    const attributes = { groups, scope: "service:checkout", start: "2026-01-01T00:00:00+00:00" };
    const data = groups === undefined ? [] : [{ type: "downtime_match", id: "d", attributes }];
    return { data, meta: { page: { total_filtered_count: data.length } } };
  }
}
