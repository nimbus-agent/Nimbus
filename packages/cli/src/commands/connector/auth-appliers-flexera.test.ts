import { afterEach, describe, expect, test } from "bun:test";

import { applyConnectorAuthParamsForService } from "./auth-appliers.ts";
import { applyFlexeraConnectorAuth } from "./auth-appliers-flexera.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";
import { parseFlags } from "./flags.ts";

const KEY = "NIMBUS_FLEXERA_REFRESH_TOKEN";
const saved = process.env[KEY];
afterEach(() => {
  if (saved === undefined) delete process.env[KEY];
  else process.env[KEY] = saved;
});

const params = (): ConnectorAuthParams => ({ service: "flexera" }) as ConnectorAuthParams;

describe("applyFlexeraConnectorAuth (Phase 8 S5a-4b)", () => {
  test("token, org id and region are passed on, trimmed", () => {
    delete process.env[KEY];
    const p = params();
    applyFlexeraConnectorAuth(p, { token: " rt ", orgId: " 123 ", region: " eu " });
    expect(p.personalAccessToken).toBe("rt");
    expect(p.flexeraOrgId).toBe("123");
    expect(p.flexeraRegion).toBe("eu");
  });

  test("the env token is the fallback; no region leaves it unset", () => {
    process.env[KEY] = "env-rt";
    const p = params();
    applyFlexeraConnectorAuth(p, { orgId: "123" });
    expect(p.personalAccessToken).toBe("env-rt");
    expect(p.flexeraRegion).toBeUndefined();
  });

  test("a missing token or org id is refused with the usage", () => {
    delete process.env[KEY];
    expect(() => applyFlexeraConnectorAuth(params(), { orgId: "1" })).toThrow(
      /--token <refresh_token>/,
    );
    expect(() => applyFlexeraConnectorAuth(params(), { token: "t" })).toThrow(/--org-id <id>/);
  });

  test("--org-id and --region parse into the flags", () => {
    const f = parseFlags(["--token", "t", "--org-id", "123", "--region", "au"]);
    expect(f.flexeraOrgId).toBe("123");
    expect(f.flexeraRegion).toBe("au");
  });

  test("the dispatcher passes every flag, and only the given ones", () => {
    delete process.env[KEY];
    const all = params();
    applyConnectorAuthParamsForService(
      "flexera",
      all,
      parseFlags(["--token", "rt", "--org-id", "9", "--region", "eu"]),
    );
    expect([all.personalAccessToken, all.flexeraOrgId, all.flexeraRegion]).toEqual([
      "rt",
      "9",
      "eu",
    ]);
    process.env[KEY] = "env-rt";
    const some = params();
    applyConnectorAuthParamsForService("flexera", some, parseFlags(["--org-id", "9"]));
    expect([some.personalAccessToken, some.flexeraOrgId, some.flexeraRegion]).toEqual([
      "env-rt",
      "9",
      undefined,
    ]);
    expect(() => applyConnectorAuthParamsForService("flexera", params(), parseFlags([]))).toThrow(
      /--org-id/,
    );
  });
});
