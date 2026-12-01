import { expect, test } from "bun:test";

import { normalizeCatalogRef } from "./catalog-ref.ts";

test("a catalog ref defaults its kind to component and its namespace to default, lower-cased", () => {
  expect(normalizeCatalogRef("payments")).toBe("component:default/payments");
  expect(normalizeCatalogRef("Component:Default/Payments")).toBe("component:default/payments");
  expect(normalizeCatalogRef("system:billing/ledger")).toBe("system:billing/ledger");
  expect(normalizeCatalogRef("platform/pay")).toBe("component:platform/pay");
});

test("a malformed ref is null", () => {
  for (const bad of ["", "a:b:c", "a/b/c", "x:", ":x", "/x", "pay ment", "a".repeat(300)]) {
    expect(normalizeCatalogRef(bad)).toBeNull();
  }
});
