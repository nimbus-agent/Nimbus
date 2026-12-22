// Test helpers for vantage-sync.test.ts: vendor-shaped Vantage rows and a fake connector session
// that answers as the 0.27 connector does (it converts the rows to the shared cost shapes first).

import type { Database } from "bun:sqlite";
import { DAY_MS, startOfUtcDay } from "../finops/cost-item-contract.ts";
import { __setFinopsSessionRunnerForTest } from "./finops-sync-transport.ts";
import {
  vantageCostKitRecommendations,
  vantageCostKitRows,
} from "./testing/cost-kit-test-helpers.ts";

export interface Seen {
  toolId: string;
  args: Record<string, unknown>;
}

export function day(offsetFromToday: number): string {
  return new Date(startOfUtcDay(Date.now()) + offsetFromToday * DAY_MS).toISOString().slice(0, 10);
}

export function costRows(services: readonly string[], days: number, amount = 10): unknown[] {
  const rows: unknown[] = [];
  for (const service of services) {
    for (let d = days; d >= 1; d -= 1) {
      rows.push({
        accrued_at: day(-d),
        amount: String(amount),
        currency: "USD",
        service,
      });
    }
  }
  return rows;
}

export const REC = {
  token: "rec_example_1",
  type: "aws:ec2:co-rightsizing",
  category: "ec2_compute_optimizer_recommender",
  provider: "aws",
  provider_account_id: "123456789012",
  service: "Amazon EC2",
  description: "Rightsize an over-provisioned EC2 instance",
  documentation_url: null,
  potential_savings: "100.00",
  resources_affected_count: 3,
  currency_code: "USD",
  created_at: "2026-11-01T00:00:00Z",
};

/**
 * A fake connector session. `grouping` is the connector's effective grouping at call time (the test
 * derives it from its vault, which tests change between syncs).
 */
export function fakeConnectorSession(
  grouping: () => readonly string[],
  replies: { costs: unknown[]; recommendations: unknown[]; shapedCosts?: unknown[] },
  seen: Seen[] = [],
  failOn?: string,
) {
  __setFinopsSessionRunnerForTest(async (_req, body) =>
    body({
      call: async (toolId, args) => {
        seen.push({ toolId, args: args as Record<string, unknown> });
        if (toolId === failOn) throw new Error("Vantage 429: rate limited");
        // The connector (0.27) converts Vantage's rows before they reach the gateway; the tests keep
        // writing vendor-shaped rows, so convert them as the connector would with the vault's grouping.
        const items =
          toolId === "vantage_cost_list"
            ? [
                ...vantageCostKitRows(replies.costs, grouping()),
                // Rows already in the connector's shape, sent as they are (a malformed one included).
                ...(replies.shapedCosts ?? []),
              ]
            : vantageCostKitRecommendations(replies.recommendations);
        return { content: [{ type: "text", text: JSON.stringify({ items, nextCursor: null }) }] };
      },
    }),
  );
  return seen;
}

export const rowsOf = (db: Database) =>
  db
    .query(
      "SELECT id, type, title, modified_at, metadata FROM item WHERE service = 'vantage' ORDER BY id",
    )
    .all();
