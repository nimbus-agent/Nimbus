import { afterEach, describe, expect, test } from "bun:test";

import { applyCloudhealthConnectorAuth } from "./auth-appliers-cloudhealth.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";

const KEY = "NIMBUS_CLOUDHEALTH_API_KEY";
const saved = process.env[KEY];
afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

const params = (): ConnectorAuthParams => ({ service: "cloudhealth" }) as ConnectorAuthParams;

describe("applyCloudhealthConnectorAuth (Phase 8 S5a-4)", () => {
  test("the flag wins, trimmed; the env is the fallback", () => {
    delete process.env[KEY];
    const p = params();
    applyCloudhealthConnectorAuth(p, " ch-key ");
    expect(p.personalAccessToken).toBe("ch-key");
    process.env[KEY] = "env-key";
    const q = params();
    applyCloudhealthConnectorAuth(q, undefined);
    expect(q.personalAccessToken).toBe("env-key");
  });

  test("no key is refused with the fix", () => {
    delete process.env[KEY];
    expect(() => applyCloudhealthConnectorAuth(params(), " ")).toThrow(/--token <api_key>/);
  });
});
