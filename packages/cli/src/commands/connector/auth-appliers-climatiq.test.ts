import { afterEach, describe, expect, test } from "bun:test";

import { applyConnectorAuthParamsForService } from "./auth-appliers.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";
import { parseFlags } from "./flags.ts";

const KEY = "NIMBUS_CLIMATIQ_API_KEY";
const saved = process.env[KEY];
afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

const params = (): ConnectorAuthParams => ({ service: "climatiq" }) as ConnectorAuthParams;

describe("nimbus connector auth climatiq (Phase 8 S5a-2)", () => {
  test("--token wins, trimmed; the env is the fallback", () => {
    process.env[KEY] = "env-key";
    const p = params();
    applyConnectorAuthParamsForService("climatiq", p, parseFlags(["--token", " cq-key "]));
    expect(p.personalAccessToken).toBe("cq-key");
    const q = params();
    applyConnectorAuthParamsForService("climatiq", q, parseFlags([]));
    expect(q.personalAccessToken).toBe("env-key");
  });

  test("no key is refused with the fix", () => {
    delete process.env[KEY];
    expect(() => applyConnectorAuthParamsForService("climatiq", params(), parseFlags([]))).toThrow(
      /Climatiq requires an API key: nimbus connector auth climatiq --token <api_key>/,
    );
  });
});
