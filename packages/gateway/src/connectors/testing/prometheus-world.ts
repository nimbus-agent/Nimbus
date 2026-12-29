// A Prometheus and an Alertmanager that answer in the process, and a sync that asks them. Test support only.

import type { Database } from "bun:sqlite";
import type { SyncContext, SyncResult } from "../../sync/types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../connector-sync-test-helpers.ts";
import { createPrometheusSyncable } from "../prometheus-sync.ts";

export const T0 = Date.UTC(2026, 11, 29, 12, 0, 0);
export const t = (min: number): number => T0 + min * 60_000;
export const BASE = "https://prom.example";
export const LABELS = {
  alertname: "HighErrorRate",
  service: "checkout",
  environment: "production",
  severity: "critical",
};

export type Firing = {
  readonly labels: Record<string, string>;
  /** First and last minute it fires at. */
  readonly from: number;
  readonly to: number;
  readonly count?: number;
  readonly summary?: string;
};

/** A Prometheus with a clock of its own, answering as 3.17 does. */
export class FakePrometheus {
  now = t(0);
  firing: Firing[] = [];
  readonly asked: URL[] = [];
  readonly secrets: (string | null)[] = [];
  /** Alertmanager's own answers, by path. */
  mutes: Readonly<Record<string, unknown>> = { "/api/v2/alerts": [], "/api/v2/silences": [] };
  /** Answers instead of the server when it returns a response. */
  override: (url: URL) => Response | undefined = () => undefined;

  readonly fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    this.asked.push(u);
    this.secrets.push(new Headers(init?.headers).get("authorization"));
    const mutes = this.mutes[u.pathname.replace("/base", "")];
    if (u.pathname.includes("/api/v2/")) return this.override(u) ?? Response.json(mutes);
    return this.override(u) ?? Response.json({ status: "success", data: this.#answer(u) });
  };

  ranges(): URL[] {
    return this.asked.filter((u) => u.pathname === "/api/v1/query_range");
  }

  #answer(u: URL): unknown {
    if (u.pathname === "/api/v1/query") {
      const seconds = this.now / 1000;
      return { resultType: "scalar", result: [seconds, String(seconds)] };
    }
    if (u.pathname === "/api/v1/alerts") {
      return {
        alerts: this.firing
          .filter((f) => t(f.from) <= this.now && this.now < t(f.to + 1))
          .map((f) => ({
            labels: { ...f.labels, instance: "node-1" },
            annotations: f.summary === undefined ? {} : { summary: f.summary },
            state: "firing",
          })),
      };
    }
    const [start, end, step] = ["start", "end", "step"].map((k) => Number(u.searchParams.get(k)));
    const result = this.firing.flatMap((f) => {
      const values: [number, string][] = [];
      for (let s = start ?? 0; s <= (end ?? 0); s += step ?? 60) {
        if (s * 1000 >= t(f.from) && s * 1000 <= t(f.to)) values.push([s, String(f.count ?? 1)]);
      }
      return values.length === 0 ? [] : [{ metric: f.labels, values }];
    });
    return { resultType: "matrix", result };
  }
}

export type StoredItem = {
  readonly externalId: string;
  readonly title: string;
  readonly preview: string;
  readonly modifiedAt: number;
  readonly meta: Record<string, unknown>;
};

/** The alerts a tool stored, the oldest first. */
export function storedAlerts(db: Database, service: string): StoredItem[] {
  const rows = db
    .query<
      {
        external_id: string;
        title: string;
        body_preview: string;
        modified_at: number;
        metadata: string;
      },
      [string]
    >(
      "SELECT external_id, title, body_preview, modified_at, metadata FROM item WHERE service = ? AND type = 'alert' ORDER BY json_extract(metadata, '$.opened_at_ms'), id",
    )
    .all(service);
  return rows.map((r) => ({
    externalId: r.external_id,
    title: r.title,
    preview: r.body_preview,
    modifiedAt: r.modified_at,
    meta: JSON.parse(r.metadata) as Record<string, unknown>,
  }));
}

export class World {
  readonly prom = new FakePrometheus();
  readonly db: Database = createMemoryIndexDb();
  cursor: string | null = null;
  readonly limited: string[] = [];
  readonly #ctx: SyncContext;

  constructor(vault: NimbusVault = createStubVault({ "prometheus.base_url": BASE })) {
    this.#ctx = syncTestContext(this.db, vault, "prometheus");
    // The real limiter would make a test wait for its next request.
    this.#ctx.rateLimiter.acquire = async (service) => {
      this.limited.push(service);
    };
  }

  async run(nowMin: number): Promise<SyncResult> {
    this.prom.now = t(nowMin);
    const result = await createPrometheusSyncable({ fetchImpl: this.prom.fetch }).sync(
      this.#ctx,
      this.cursor,
    );
    this.cursor = result.cursor;
    return result;
  }

  items(): StoredItem[] {
    return storedAlerts(this.db, "prometheus");
  }

  only(): StoredItem {
    const [one, ...rest] = this.items();
    if (one === undefined || rest.length > 0) throw new Error(`${this.items().length} items`);
    return one;
  }
}
