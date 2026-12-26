import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { applyMondayConnectorAuth } from "./auth-appliers-vcs.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";

const KEY = "NIMBUS_MONDAY_API_TOKEN";
let original: string | undefined;
beforeEach(() => {
  original = process.env[KEY];
});
afterEach(() => {
  if (original === undefined) delete process.env[KEY];
  else process.env[KEY] = original;
});

const params = (): ConnectorAuthParams => ({ service: "monday" }) as ConnectorAuthParams;

describe("applyMondayConnectorAuth", () => {
  test("takes the flag, then the environment", () => {
    const p = params();
    process.env[KEY] = "from-env";
    applyMondayConnectorAuth(p, "from-flag");
    expect(p.personalAccessToken).toBe("from-flag");
    applyMondayConnectorAuth(p, undefined);
    expect(p.personalAccessToken).toBe("from-env");
  });

  test("with neither it says how, and that the token can do everything its user can", () => {
    delete process.env[KEY];
    expect(() => applyMondayConnectorAuth(params(), undefined)).toThrow(
      "A personal token can do everything its user can",
    );
  });
});
