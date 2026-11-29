import { describe, expect, test } from "bun:test";

import type { ServiceConfig } from "./dora-config.ts";
import { unknownServiceMessage } from "./unknown-service.ts";

function configs(ids: readonly string[]): ReadonlyMap<string, ServiceConfig> {
  return new Map(ids.map((id) => [id, {} as ServiceConfig]));
}

describe("unknownServiceMessage", () => {
  test("no configured services says so and names both config sections", () => {
    expect(unknownServiceMessage("x", configs([]))).toBe(
      'unknown service "x" — none are configured; add [metrics.dora.x] or [ci.service.x] to nimbus.toml',
    );
  });

  test("lists the configured ids, sorted", () => {
    expect(unknownServiceMessage("paymnt", configs(["web", "payment"]))).toBe(
      'unknown service "paymnt" — configured: payment, web; add [metrics.dora.paymnt] or [ci.service.paymnt] to nimbus.toml',
    );
  });

  test("lists at most 25 ids and counts the rest", () => {
    const ids = Array.from({ length: 30 }, (_, i) => `svc-${String(i).padStart(2, "0")}`);
    const msg = unknownServiceMessage("x", configs(ids));
    expect(msg).toContain("svc-24 (+5 more)");
    expect(msg).not.toContain("svc-25");
  });
});
