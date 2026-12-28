import { expect, test } from "bun:test";
import { CONNECTOR_SERVICE_IDS } from "../../connector-catalog.ts";
import { LAZY_MESH } from "../keys.ts";
import { meshSlotOf } from "./listing-table.ts";

/**
 * `meshSlotOf` answers with the phase 3 bundle for a service it does not know, so a new slot that
 * nobody added to its tables would keep the old credential after a sign-in, and the bundle would be
 * restarted instead. Obsidian has no credential and is not in the catalog.
 */
test("every slot is the one some service runs in", () => {
  const homes = new Set(CONNECTOR_SERVICE_IDS.map((service) => meshSlotOf(service)));
  const without = Object.values(LAZY_MESH).filter((slot) => !homes.has(slot));
  expect(without).toEqual([LAZY_MESH.obsidian]);
});
