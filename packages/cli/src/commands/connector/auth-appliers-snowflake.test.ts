import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyConnectorAuthParamsForService } from "./auth-appliers.ts";
import { applySnowflakeConnectorAuth } from "./auth-appliers-snowflake.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";
import { parseFlags } from "./flags.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-sf-key-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const params = (): ConnectorAuthParams => ({ service: "snowflake" }) as ConnectorAuthParams;

describe("connector auth snowflake (key pair, Phase 8 S4b)", () => {
  test("--account, --user and --private-key-file become the request; the key is read from the file", () => {
    const file = join(dir, "rsa_key.p8");
    writeFileSync(file, "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n");
    const f = parseFlags([
      "snowflake",
      "--account",
      " myorg.myaccount ",
      "--user",
      "cost_reader",
      "--private-key-file",
      file,
    ]);
    const p = params();
    applyConnectorAuthParamsForService("snowflake", p, f);
    expect(p.snowflakeAccount).toBe("myorg.myaccount");
    expect(p.username).toBe("cost_reader");
    expect(p.snowflakePrivateKey).toContain("BEGIN PRIVATE KEY");
  });

  test("each missing part is a named error before any request", () => {
    expect(() => applySnowflakeConnectorAuth(params(), {})).toThrow(/--account/);
    expect(() => applySnowflakeConnectorAuth(params(), { account: "a1" })).toThrow(/--user/);
    expect(() => applySnowflakeConnectorAuth(params(), { account: "a1", user: "u" })).toThrow(
      /--private-key-file/,
    );
    expect(() =>
      applySnowflakeConnectorAuth(params(), {
        account: "a1",
        user: "u",
        privateKeyFile: join(dir, "missing.p8"),
      }),
    ).toThrow(/could not be read/);
  });
});
