import { describe, expect, test } from "bun:test";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";

import {
  mintSnowflakeJwt,
  SnowflakeKeyError,
  snowflakeHost,
  snowflakeJwtAccount,
} from "./snowflake-keypair-jwt.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const NOW = Date.UTC(2026, 11, 1, 12);

const part = (jwt: string, i: number) =>
  JSON.parse(Buffer.from(jwt.split(".")[i] as string, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;

describe("snowflakeJwtAccount", () => {
  test.each([
    ["xy12345.us-east-2.aws", "XY12345"],
    ["xy12345.us-east-1", "XY12345"],
    ["xy12345.privatelink", "XY12345"],
    ["XY12345.US-EAST-2", "XY12345"],
    ["xy12345", "XY12345"],
    ["myorg-myaccount", "MYORG-MYACCOUNT"],
    ["myorg.myaccount", "MYORG-MYACCOUNT"],
    ["xy12345-abc.global", "XY12345"],
    ["XY12345-ABC.GLOBAL", "XY12345"],
    ["acme.global", "ACME"],
  ])("%s → %s", (account, want) => {
    expect(snowflakeJwtAccount(account)).toBe(want);
  });
});

describe("snowflakeHost", () => {
  test.each([
    ["myorg.myaccount", "https://myorg-myaccount.snowflakecomputing.com"],
    ["my_org.my_account", "https://my-org-my-account.snowflakecomputing.com"],
    ["xy12345.us-east-2.aws", "https://xy12345.us-east-2.aws.snowflakecomputing.com"],
    ["xy12345-abc.global", "https://xy12345-abc.global.snowflakecomputing.com"],
    ["myorg-myaccount", "https://myorg-myaccount.snowflakecomputing.com"],
  ])("%s → %s", (account, want) => {
    expect(snowflakeHost(account)).toBe(want);
  });

  test.each(["attacker.example#", "a@b", "x:443", "x/..", "a..b", "", "-x", "x y", "x?y"])(
    "refuses %p",
    (account) => {
      expect(snowflakeHost(account)).toBeNull();
    },
  );
});

describe("mintSnowflakeJwt", () => {
  test("RS256 claims per Snowflake: uppercase account and user, the SPKI fingerprint, 59 minutes", () => {
    const jwt = mintSnowflakeJwt({
      account: "xy12345.us-east-2.aws",
      user: "cost_reader",
      privateKeyPem: PEM,
      nowMs: NOW,
    });
    expect(part(jwt, 0)).toEqual({ alg: "RS256", typ: "JWT" });
    const der = createPublicKey(PEM).export({ type: "spki", format: "der" });
    const fp = createHash("sha256").update(der).digest("base64");
    expect(fp.endsWith("=")).toBe(true);
    const claims = part(jwt, 1);
    expect(claims).toEqual({
      iss: `XY12345.COST_READER.SHA256:${fp}`,
      sub: "XY12345.COST_READER",
      iat: NOW / 1000,
      exp: NOW / 1000 + 3540,
    });
    const [h, p, sig] = jwt.split(".") as [string, string, string];
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${h}.${p}`),
        createPublicKey(PEM),
        Buffer.from(sig, "base64url"),
      ),
    ).toBe(true);
    expect(jwt).not.toContain("=");
  });

  test("an encrypted or unreadable key is a named error, never a token", () => {
    const encrypted = privateKey
      .export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "pw" })
      .toString();
    expect(() =>
      mintSnowflakeJwt({ account: "a1", user: "u", privateKeyPem: encrypted, nowMs: NOW }),
    ).toThrow(SnowflakeKeyError);
    expect(() =>
      mintSnowflakeJwt({ account: "a1", user: "u", privateKeyPem: "not a key", nowMs: NOW }),
    ).toThrow(SnowflakeKeyError);
  });

  test("an EC key is refused (Snowflake key-pair auth is RSA)", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    expect(() =>
      mintSnowflakeJwt({ account: "a1", user: "u", privateKeyPem: ec, nowMs: NOW }),
    ).toThrow(SnowflakeKeyError);
  });
});
