import { afterEach, describe, expect, test } from "bun:test";

import { applyBackstageConnectorAuth } from "./auth-appliers-observability.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";

const KEYS = [
  "NIMBUS_BACKSTAGE_URL",
  "BACKSTAGE_URL",
  "NIMBUS_BACKSTAGE_TOKEN",
  "BACKSTAGE_TOKEN",
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const params = (): ConnectorAuthParams => ({ service: "backstage" }) as ConnectorAuthParams;

describe("applyBackstageConnectorAuth", () => {
  test("flags win, and the base URL loses its trailing slashes", () => {
    for (const k of KEYS) delete process.env[k];
    const p = params();
    applyBackstageConnectorAuth(p, " tok ", "https://backstage.example//");
    expect(p.apiBaseUrl).toBe("https://backstage.example");
    expect(p.personalAccessToken).toBe("tok");
  });

  test("the env fallbacks apply when no flag is given", () => {
    for (const k of KEYS) delete process.env[k];
    process.env["BACKSTAGE_URL"] = "https://bs.acme.test/";
    process.env["NIMBUS_BACKSTAGE_TOKEN"] = "env-tok";
    const p = params();
    applyBackstageConnectorAuth(p, undefined, undefined);
    expect(p.apiBaseUrl).toBe("https://bs.acme.test");
    expect(p.personalAccessToken).toBe("env-tok");
  });

  test("a missing base URL or token is refused with the fix", () => {
    for (const k of KEYS) delete process.env[k];
    expect(() => applyBackstageConnectorAuth(params(), "tok", undefined)).toThrow(
      /--api-base https:\/\/backstage.example\//,
    );
    expect(() => applyBackstageConnectorAuth(params(), "  ", "https://bs.acme.test")).toThrow(
      /requires a token/,
    );
  });
});
