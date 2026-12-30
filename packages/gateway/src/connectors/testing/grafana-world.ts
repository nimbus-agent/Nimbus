// A Grafana that answers in the process as 13.4.1 does, and a sync that asks it. Test support only.

import type { Database } from "bun:sqlite";
import type { SyncContext, SyncResult } from "../../sync/types.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../connector-sync-test-helpers.ts";
import { createGrafanaSyncable } from "../grafana-sync.ts";
import { type StoredItem, storedAlerts, t } from "./prometheus-world.ts";

export const GRAFANA = "https://grafana.example";
export const GRAFANA_TOKEN = "glsa-test-token";
export const ALERTS_PATH = "/api/alertmanager/grafana/api/v2/alerts";

export type GrafanaFiring = {
  readonly labels: Record<string, string>;
  /** The minute its `startsAt` names, and the last one it is listed in. */
  readonly from: number;
  readonly to: number;
  readonly summary?: string;
  readonly silenced?: boolean;
};

export class GrafanaWorld {
  now = t(0);
  firing: GrafanaFiring[] = [];
  readonly asked: URL[] = [];
  readonly secrets: (string | null)[] = [];
  readonly db: Database = createMemoryIndexDb();
  cursor: string | null = null;
  readonly limited: string[] = [];
  readonly warned: unknown[] = [];
  /** Answers instead of the server when it returns a response. */
  override: (url: URL) => Response | undefined = () => undefined;
  readonly #ctx: SyncContext;

  constructor() {
    const vault = createStubVault({ "grafana.url": GRAFANA, "grafana.api_token": GRAFANA_TOKEN });
    this.#ctx = syncTestContext(this.db, vault, "grafana");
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
    this.secrets.push(new Headers(init?.headers).get("authorization"));
    const headers = { date: new Date(this.now).toUTCString() };
    const answer = u.pathname === ALERTS_PATH ? this.#alerts() : [{ uid: "d1", title: "Shop" }];
    return this.override(u) ?? Response.json(answer, { headers });
  };

  async run(nowMin: number): Promise<SyncResult> {
    this.now = t(nowMin);
    const syncable = createGrafanaSyncable({
      ensureGrafanaMcpRunning: async () => {},
      fetchImpl: this.fetch,
    });
    const result = await syncable.sync(this.#ctx, this.cursor);
    this.cursor = result.cursor;
    return result;
  }

  alerts(): StoredItem[] {
    return storedAlerts(this.db, "grafana");
  }

  dashboards(): number {
    return this.db.query("SELECT 1 FROM item WHERE type = 'dashboard'").all().length;
  }

  #alerts(): unknown {
    return this.firing
      .filter((f) => t(f.from) <= this.now && this.now < t(f.to + 1))
      .map((f) => ({
        annotations: f.summary === undefined ? {} : { summary: f.summary },
        labels: { ...f.labels, __alert_rule_uid__: "r1", grafana_folder: "Shop" },
        startsAt: new Date(t(f.from)).toISOString(),
        endsAt: new Date(this.now + 120_000).toISOString(),
        updatedAt: new Date(this.now).toISOString(),
        fingerprint: "f",
        receivers: [{ name: "empty" }],
        status: {
          state: f.silenced === true ? "suppressed" : "active",
          silencedBy: f.silenced === true ? ["s1"] : [],
          inhibitedBy: [],
        },
      }));
  }
}
