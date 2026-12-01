import { afterEach, describe, expect, test } from "bun:test";

import { applyStatsigConnectorAuth } from "./auth-appliers-observability.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";

const KEYS = ["NIMBUS_STATSIG_API_KEY", "STATSIG_API_KEY"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const params = (): ConnectorAuthParams => ({ service: "statsig" }) as ConnectorAuthParams;

describe("applyStatsigConnectorAuth", () => {
  test("the flag wins, trimmed", () => {
    for (const k of KEYS) delete process.env[k];
    const p = params();
    applyStatsigConnectorAuth(p, " console-key ");
    expect(p.personalAccessToken).toBe("console-key");
  });

  test("the env fallback applies when no flag is given", () => {
    for (const k of KEYS) delete process.env[k];
    process.env["STATSIG_API_KEY"] = "env-key";
    const p = params();
    applyStatsigConnectorAuth(p, undefined);
    expect(p.personalAccessToken).toBe("env-key");
  });

  test("no key is refused with the fix", () => {
    for (const k of KEYS) delete process.env[k];
    expect(() => applyStatsigConnectorAuth(params(), "  ")).toThrow(/--token <key>/);
  });
});
