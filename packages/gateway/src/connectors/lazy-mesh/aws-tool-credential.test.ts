import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createMockVault } from "../../vault/mock.ts";
import {
  AWS_PROFILE_REFUSALS,
  AwsProfileRefusedError,
  type AwsToolCredentialDeps,
  resolveAwsToolCredential,
} from "./aws-tool-credential.ts";
import {
  type AwsReply,
  exited,
  exportJson,
  type FakeAws,
  fakeAws,
  ledgerDb,
  replied,
} from "./testing/aws-tools.test-helpers.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const KEYS = { "aws.access_key_id": "AKIASTORED", "aws.secret_access_key": "stored-secret" };

let db: Database;
beforeEach(() => {
  db = ledgerDb();
});
afterEach(() => db.close());

async function resolve(
  secrets: Readonly<Record<string, string>>,
  aws: FakeAws = fakeAws(),
  over: Partial<AwsToolCredentialDeps> = {},
) {
  const vault = createMockVault();
  for (const [key, value] of Object.entries(secrets)) await vault.set(key, value);
  return resolveAwsToolCredential({
    vault,
    auditDb: db,
    platform: "linux",
    now: () => NOW,
    ...aws,
    ...over,
  });
}

/** The refusal's text; fails when nothing is refused or something else is thrown. */
async function refusal(run: Promise<unknown>): Promise<string> {
  const err = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AwsProfileRefusedError);
  return (err as Error).message;
}

const rows = (): Record<string, unknown>[] =>
  db.query("SELECT * FROM egress_ledger").all() as Record<string, unknown>[];

const awsVariables = (env: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("AWS_")));

describe("a stored profile alone", () => {
  test("the child gets the exported credential and never the profile", async () => {
    const aws = fakeAws({ region: "eu-west-1" });
    const got = await resolve({ "aws.profile": "dev" }, aws);
    expect(got).toEqual({
      kind: "ready",
      region: "eu-west-1",
      variables: {
        AWS_ACCESS_KEY_ID: "ASIAEXPORTED",
        AWS_SECRET_ACCESS_KEY: "exported-secret",
        AWS_SESSION_TOKEN: "exported-token",
        AWS_REGION: "eu-west-1",
        AWS_DEFAULT_REGION: "eu-west-1",
        AWS_CONFIG_FILE: "/dev/null",
        AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
        AWS_EC2_METADATA_DISABLED: "true",
        AWS_CLI_OUTPUT_ENCODING: "UTF-8",
      },
    });
    expect(aws.calls.map((c) => c.args)).toEqual([
      ["configure", "export-credentials", "--profile", "dev", "--format", "process"],
      ["configure", "get", "region", "--profile", "dev"],
    ]);
  });

  test("on Windows the child's config files are NUL", async () => {
    const got = await resolve({ "aws.profile": "dev" }, fakeAws(), { platform: "win32" });
    if (got.kind !== "ready") throw new Error("not ready");
    expect(got.variables["AWS_CONFIG_FILE"]).toBe("NUL");
    expect(got.variables["AWS_SHARED_CREDENTIALS_FILE"]).toBe("NUL");
  });

  test("the command gets no credential of the gateway's own environment, and a readable output", async () => {
    const names = ["AWS_ACCESS_KEY_ID", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_CONFIG_FILE"];
    const before = names.map((n) => process.env[n]);
    try {
      for (const n of names) process.env[n] = `gateway-${n}`;
      const aws = fakeAws();
      await resolve({ "aws.profile": "dev" }, aws);
      expect(aws.calls).toHaveLength(2);
      for (const { env } of aws.calls) {
        const { AWS_SHARED_CREDENTIALS_FILE: _maybe, ...rest } = awsVariables(env);
        expect(rest).toEqual({
          AWS_CONFIG_FILE: "gateway-AWS_CONFIG_FILE",
          AWS_CLI_OUTPUT_ENCODING: "UTF-8",
        });
      }
    } finally {
      names.forEach((n, i) => {
        const value = before[i];
        if (value === undefined) delete process.env[n];
        else process.env[n] = value;
      });
    }
  });

  test("the ledger row stands when the command starts; the region command has none", async () => {
    let atSpawn = -1;
    const aws = fakeAws({
      region: "eu-west-1",
      exportReply: () => {
        atSpawn = rows().length;
        return replied(exportJson());
      },
    });
    await resolve({ "aws.profile": "dev-team" }, aws);
    expect(atSpawn).toBe(1);
    expect(rows()).toHaveLength(1);
    const row = rows()[0] ?? {};
    expect(row["source_type"]).toBe("credential");
    expect(row["method"]).toBe("aws.profile_export");
    expect(row["destination"]).toBe("aws");
    expect(row["source_id"]).toMatch(/^nimbus-[0-9a-f]{8}$/);
    expect(JSON.stringify(row)).not.toContain("dev-team");
    expect(JSON.stringify(row)).not.toContain("exported");
  });

  test("a ledger that cannot be written is not a refusal, and starts nothing", async () => {
    db.run("DROP TABLE egress_ledger");
    const aws = fakeAws();
    const err = await resolve({ "aws.profile": "dev" }, aws).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(AwsProfileRefusedError);
    expect(aws.calls).toEqual([]);
  });

  test("a credential with an end says when", async () => {
    for (const [over, expiresAt] of [
      [{ Expiration: "2026-12-30T13:00:00+00:00" }, NOW + 3_600_000],
      [{ Expiration: "2026-12-30T12:01:01Z" }, NOW + 61_000],
      [{ SessionToken: undefined }, undefined],
    ] as const) {
      const got = await resolve(
        { "aws.profile": "dev" },
        fakeAws({ exportReply: replied(exportJson(over)) }),
      );
      expect(got.kind === "ready" ? got.expiresAt : "none").toBe(expiresAt);
    }
  });
});

describe("a profile that cannot be used", () => {
  const nothingRan = (aws: FakeAws): void => {
    expect(aws.calls).toEqual([]);
    expect(rows()).toEqual([]);
  };

  test("a name that would be read as a flag, or holds a control character, starts nothing", async () => {
    for (const name of ["--debug", "-x", "a\nb", "a\u007fb"]) {
      const aws = fakeAws();
      expect(await refusal(resolve({ "aws.profile": name }, aws))).toBe(
        AWS_PROFILE_REFUSALS.badName,
      );
      nothingRan(aws);
    }
  });

  test("no AWS CLI, or on Windows a script that cannot be started", async () => {
    const none = fakeAws({ aws: undefined });
    expect(await refusal(resolve({ "aws.profile": "dev" }, none))).toBe(AWS_PROFILE_REFUSALS.noCli);
    nothingRan(none);
    const script = fakeAws({ aws: String.raw`C:\Python\Scripts\aws.cmd` });
    expect(await refusal(resolve({ "aws.profile": "dev" }, script, { platform: "win32" }))).toBe(
      AWS_PROFILE_REFUSALS.noCli,
    );
    nothingRan(script);
  });

  test("on Windows an .EXE is a program, however it is written", async () => {
    const upper = String.raw`C:\AWSCLIV2\AWS.EXE`;
    const seen: string[] = [];
    const got = await resolve({ "aws.profile": "dev" }, fakeAws(), {
      platform: "win32",
      resolveAws: () => upper,
      run: async (argv) => {
        seen.push(argv[0] ?? "");
        return replied(exportJson());
      },
    });
    expect(got.kind).toBe("ready");
    expect(seen).toEqual([upper, upper]);
  });

  test("without an egress ledger the profile is not used", async () => {
    const aws = fakeAws();
    expect(await refusal(resolve({ "aws.profile": "dev" }, aws, { auditDb: undefined }))).toBe(
      AWS_PROFILE_REFUSALS.noLedger,
    );
    expect(aws.calls).toEqual([]);
  });

  const SAID = "arn:aws:iam::123456789012:user/dana";
  const replies: ReadonlyArray<[string, AwsReply, keyof typeof AWS_PROFILE_REFUSALS]> = [
    ["an ended sign-in", exited(255, SAID), "noCredential"],
    ["no answer in time", exited(null, SAID), "noAnswer"],
    ["no JSON", replied(SAID), "unusable"],
    ["another version", replied(exportJson({ Version: 2, x: SAID })), "unusable"],
    ["no key", replied(exportJson({ AccessKeyId: undefined })), "unusable"],
    ["no secret", replied(exportJson({ SecretAccessKey: "" })), "unusable"],
    ["a key with a line break", replied(exportJson({ AccessKeyId: "A\nB" })), "unusable"],
    ["a token that is no text", replied(exportJson({ SessionToken: 5 })), "unusable"],
    ["a time that is only a year", replied(exportJson({ Expiration: "2027" })), "unusable"],
    ["a time that is no text", replied(exportJson({ Expiration: 1 })), "unusable"],
    ["60 s left", replied(exportJson({ Expiration: "2026-12-30T12:01:00Z" })), "unusable"],
  ];
  for (const [name, exportReply, reason] of replies) {
    test(`${name}: a fixed text, and none of the CLI's words`, async () => {
      const text = await refusal(resolve({ "aws.profile": "dev" }, fakeAws({ exportReply })));
      expect(text).toBe(AWS_PROFILE_REFUSALS[reason]);
      expect(text).not.toContain("123456789012");
      expect(JSON.stringify(rows())).not.toContain("123456789012");
    });
  }
});

describe("stored access keys", () => {
  test("they are used as they are: no command, no row, and no profile beside them", async () => {
    const aws = fakeAws();
    const got = await resolve(
      { ...KEYS, "aws.profile": "dev", "aws.default_region": "eu-west-1" },
      aws,
    );
    if (got.kind !== "ready") throw new Error("not ready");
    expect(got.variables["AWS_ACCESS_KEY_ID"]).toBe("AKIASTORED");
    expect(got.variables["AWS_PROFILE"]).toBeUndefined();
    expect(got.variables["AWS_SESSION_TOKEN"]).toBeUndefined();
    expect(got.expiresAt).toBeUndefined();
    expect(aws.calls).toEqual([]);
    expect(rows()).toEqual([]);
  });

  test("without a stored region the profile's is read, and nothing is exported", async () => {
    const aws = fakeAws({ region: "eu-north-1" });
    const got = await resolve({ ...KEYS, "aws.profile": "dev" }, aws);
    expect(got.kind === "ready" ? got.region : "none").toBe("eu-north-1");
    expect(aws.exports()).toBe(0);
    expect(rows()).toEqual([]);
  });

  test("a profile name that is not usable only costs the region", async () => {
    const aws = fakeAws({ region: "eu-north-1" });
    const got = await resolve({ ...KEYS, "aws.profile": "--debug" }, aws);
    expect(got.kind === "ready" ? got.region : "none").toBe("");
    expect(aws.calls).toEqual([]);
  });
});

describe("the region", () => {
  const regionOf = async (
    secrets: Readonly<Record<string, string>>,
    region?: string | AwsReply,
  ): Promise<string> => {
    const got = await resolve(
      { "aws.profile": "dev", ...secrets },
      fakeAws(region === undefined ? {} : { region }),
    );
    if (got.kind !== "ready") throw new Error("not ready");
    expect(got.variables["AWS_REGION"]).toBe(got.region === "" ? undefined : got.region);
    return got.region;
  };

  test("a stored one wins; one that is not a region gives way to the profile's", async () => {
    expect(await regionOf({ "aws.default_region": "us-west-2" }, "eu-west-1")).toBe("us-west-2");
    expect(await regionOf({ "aws.default_region": 'x"))' }, "eu-west-1")).toBe("eu-west-1");
  });

  test("a profile without one, or with one that is no region, leaves it out", async () => {
    expect(await regionOf({})).toBe("");
    expect(await regionOf({}, exited(null))).toBe("");
    expect(await regionOf({}, 'eu"west')).toBe("");
  });
});

test("nothing usable stored: nothing is asked", async () => {
  const aws = fakeAws();
  expect(await resolve({}, aws)).toEqual({ kind: "none" });
  expect(await resolve({ "aws.access_key_id": "AKIASTORED" }, aws)).toEqual({ kind: "none" });
  expect(aws.calls).toEqual([]);
});
