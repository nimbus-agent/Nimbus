import { expect, test } from "bun:test";

import type { Syncable } from "../sync/types.ts";
import { registerCatalogAndQualitySyncables } from "./catalog-syncables.ts";

test("registers Monte Carlo, Bigeye, Backstage and Prometheus", () => {
  const ids: string[] = [];
  registerCatalogAndQualitySyncables({ register: (s: Syncable) => ids.push(s.serviceId) } as never);
  expect(ids).toEqual(["montecarlo", "bigeye", "backstage", "prometheus"]);
});
