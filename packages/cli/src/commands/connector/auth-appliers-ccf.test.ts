import { afterEach, describe, expect, test } from "bun:test";

import { applyConnectorAuthParamsForService } from "./auth-appliers.ts";
import { applyCcfConnectorAuth } from "./auth-appliers-ccf.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";
import { parseFlags } from "./flags.ts";

const KEY = "NIMBUS_CCF_URL";
const saved = process.env[KEY];
afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

const params = (): ConnectorAuthParams =>
  ({ service: "cloud_carbon_footprint" }) as ConnectorAuthParams;

describe("applyCcfConnectorAuth (Phase 8 S5a-1)", () => {
  test("the flag wins, and the base loses its trailing slashes", () => {
    process.env[KEY] = "https://env.example.test";
    const p = params();
    applyCcfConnectorAuth(p, " https://ccf.example.test// ");
    expect(p.apiBaseUrl).toBe("https://ccf.example.test");
  });

  test("the env fallback applies when no flag is given", () => {
    process.env[KEY] = "http://localhost:4000/";
    const p = params();
    applyCcfConnectorAuth(p, undefined);
    expect(p.apiBaseUrl).toBe("http://localhost:4000");
  });

  test("no base is a named error before any request", () => {
    delete process.env[KEY];
    expect(() => applyCcfConnectorAuth(params(), undefined)).toThrow(/--api-base/);
  });

  test("the dispatcher routes --api-base, and never sets a token", () => {
    delete process.env[KEY];
    const p = params();
    applyConnectorAuthParamsForService(
      "cloud_carbon_footprint",
      p,
      parseFlags(["--api-base", "https://ccf.example.test/"]),
    );
    expect(p.apiBaseUrl).toBe("https://ccf.example.test");
    expect(p.personalAccessToken).toBeUndefined();
  });
});
