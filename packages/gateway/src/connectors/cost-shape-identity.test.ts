/**
 * The cost-kit move (@nimbus-dev/connectors 0.27) must not move an indexed series, a recommendation
 * id or an index item. Each case maps what the new connectors return (`newShape`) and must equal
 * what the mappers produced from the connectors' raw output before the move (`expected`), which was
 * captured once, from the old mappers, in `cost-shape-identity.fixtures.json`.
 */
import { describe, expect, it } from "bun:test";
import fixtures from "./cost-shape-identity.fixtures.json";
import { type K8sAggregate, type K8sCostService, mapK8sCostRow } from "./k8s-cost-mapping.ts";
import { mapVantageCostRow, mapVantageRecommendationToItem } from "./vantage-cost-mapping.ts";

const SYNCED_AT = fixtures.syncedAt;
const VANTAGE_COST_CASES = fixtures.vantageCostCases;
const VANTAGE_RECOMMENDATION_CASES = fixtures.vantageRecommendationCases;
const K8S_COST_CASES = fixtures.k8sCostCases;

function k8sService(name: string): K8sCostService {
  if (name !== "opencost" && name !== "kubecost") throw new Error(`unknown service ${name}`);
  return name;
}

function k8sAggregate(name: string): K8sAggregate {
  if (name !== "namespace" && name !== "controller") throw new Error(`unknown aggregate ${name}`);
  return name;
}

describe("cost-kit shapes keep every series and item identical", () => {
  it("covers every case the move could disturb", () => {
    expect(VANTAGE_COST_CASES.length).toBeGreaterThanOrEqual(17);
    expect(VANTAGE_RECOMMENDATION_CASES.length).toBeGreaterThanOrEqual(4);
    expect(K8S_COST_CASES.length).toBeGreaterThanOrEqual(6);
  });

  for (const c of VANTAGE_COST_CASES) {
    it(`vantage cost: ${c.name}`, () => {
      expect(c.expected).not.toBeNull();
      // `as unknown`: the JSON's inferred types are wider than the mapper's; equality is what matters.
      expect(mapVantageCostRow(c.newShape, { scopeId: c.scopeId }) as unknown).toEqual(c.expected);
    });
  }

  for (const c of VANTAGE_RECOMMENDATION_CASES) {
    it(`vantage recommendation: ${c.name}`, () => {
      if (c.expected === null) {
        // The connector drops a recommendation without a token; it never reaches the mapper.
        expect(c.newShape).toBeNull();
        return;
      }
      expect(
        mapVantageRecommendationToItem(c.newShape, { syncedAt: SYNCED_AT }) as unknown,
      ).toEqual(c.expected);
    });
  }

  for (const c of K8S_COST_CASES) {
    it(`kubernetes cost: ${c.name}`, () => {
      expect(c.expected).not.toBeNull();
      expect(
        mapK8sCostRow(c.newShape, {
          service: k8sService(c.service),
          scopeId: c.scopeId,
          aggregate: k8sAggregate(c.aggregate),
        }) as unknown,
      ).toEqual(c.expected);
    });
  }
});
