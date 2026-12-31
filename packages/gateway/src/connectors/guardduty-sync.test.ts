import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AwsSecurityConfig } from "../config/aws-security-toml.ts";
import type { StrictConfig } from "../config/strict-section.ts";
import { LocalIndex } from "../index/local-index.ts";
import { type SyncContext, SyncRequestFailedError, type SyncResult } from "../sync/types.ts";
import type { AwsLimits, awsCallOf } from "./_lib/aws-cli.ts";
import { isAwsSecurityRefusal } from "./_lib/aws-security-run.ts";
import { createStubVault, syncTestContext } from "./connector-sync-test-helpers.ts";
import { guarddutyRegions, type RegionReport } from "./guardduty/region-state.ts";
import { FakeGuardduty, OWN_REGION } from "./guardduty/testing/fake-guardduty.ts";
import { DETECTOR, finding, findingId } from "./guardduty/testing/findings.ts";
import { createGuarddutySyncable, type GuarddutySyncable } from "./guardduty-sync.ts";

const START = Date.parse("2026-12-30T09:00:00Z");
const MINUTE = 60_000;
const EU = "eu-west-1";
const US = "us-east-1";
const AWS_KEYS = {
  "aws.access_key_id": "id",
  "aws.secret_access_key": "word",
  "aws.default_region": OWN_REGION,
};

let db: Database;
let ctx: SyncContext;
let aws: FakeGuardduty;
let now: number;
let config: StrictConfig<AwsSecurityConfig>;
let cursor: string | null;
let syncable: GuarddutySyncable;
let limits: AwsLimits[];
let credentials: unknown[];

const withRegions = (...regions: string[]) => {
  config = { kind: "ok", config: { guardduty: true, security_hub: false, regions } };
};
const contextOf = (keys: Record<string, string>) =>
  syncTestContext(db, createStubVault(keys), "guardduty");

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  ctx = contextOf(AWS_KEYS);
  aws = new FakeGuardduty();
  now = START;
  cursor = null;
  limits = [];
  credentials = [];
  withRegions();
  const awsCall: typeof awsCallOf = (_ctx, _signal, used) => {
    credentials.push(used);
    return (args, l) => {
      limits.push(l);
      return aws.run(args);
    };
  };
  syncable = createGuarddutySyncable({ config: () => config, awsCall, now: () => now });
});
afterEach(() => db.close());

/** One run as the scheduler makes it: the cursor of a failed run counts too. */
async function run(): Promise<SyncResult | SyncRequestFailedError> {
  now += 5 * MINUTE;
  aws.commands.length = 0;
  try {
    const done = await syncable.sync(ctx, cursor);
    cursor = done.cursor;
    return done;
  } catch (e) {
    if (!(e instanceof SyncRequestFailedError)) throw e;
    cursor = e.resumeCursor ?? cursor;
    return e;
  }
}
const regionsRead = () => [
  ...new Set(aws.commands.map((c) => c[c.indexOf("--region") + 1] ?? "own")),
];
const report = (): readonly Omit<RegionReport, "readMs">[] =>
  guarddutyRegions(cursor, config.kind === "ok" ? config.config.regions : [], now).map(
    ({ name, state }) => ({ name, state }),
  );
const state = (n: number) => ctx.storedThreat(findingId(n))?.state;
/** The three detectors differ, as they do in AWS. */
const threeRegions = () => {
  aws.region(US).detector = "dd02";
  aws.region(OWN_REGION).detector = "dd03";
  aws.put(EU, finding({ id: findingId(1), region: EU }));
  aws.put(US, finding({ id: findingId(2), region: US }));
  aws.put(OWN_REGION, finding({ id: findingId(3), region: OWN_REGION }));
};

describe("a run", () => {
  test("reads each Region of the settings with one credential, a time limit and a size limit", async () => {
    threeRegions();
    withRegions(EU, US);
    expect(await run()).toMatchObject({ itemsUpserted: 2, itemsDeleted: 0, hasMore: false });
    expect(regionsRead()).toEqual([EU, US]);
    expect(credentials).toHaveLength(1);
    expect(credentials[0]).toMatchObject({ AWS_ACCESS_KEY_ID: "id" });
    expect(new Set(limits.map((l) => JSON.stringify(l)))).toEqual(
      new Set([JSON.stringify({ timeoutMs: 60_000, maxStdoutBytes: 32 * 1024 * 1024 })]),
    );
    expect(report()).toEqual([
      { name: EU, state: "read" },
      { name: US, state: "read" },
    ]);
  });

  test("without a Region in the settings: the stored one, asked for without --region", async () => {
    threeRegions();
    await run();
    expect(state(3)).toBe("open");
    expect(aws.commands.flat()).not.toContain("--region");
    expect(aws.commands[0]).not.toContain("configure");
    expect(report()).toEqual([{ name: OWN_REGION, state: "read" }]);
  });

  test("without a stored Region: the name in the local AWS settings", async () => {
    ctx = contextOf({ "aws.profile": "work" });
    await run();
    expect(aws.commands[0]).toEqual(["configure", "get", "region"]);
    expect(report()).toEqual([{ name: OWN_REGION, state: "read" }]);
    aws.profile = "";
    await run();
    expect(report()).toEqual([{ name: null, state: "read" }]);
  });

  test("another Region in the local AWS settings is read afresh, not as the old one", async () => {
    ctx = contextOf({ "aws.profile": "work" });
    await run();
    aws.profile = "eu-north-1\n";
    await run();
    expect(aws.asked("list-detectors")).toHaveLength(1);
    expect(report()).toEqual([{ name: "eu-north-1", state: "read" }]);
  });

  test("no AWS credentials, no command", async () => {
    ctx = contextOf({});
    expect(await run()).toMatchObject({ itemsUpserted: 0, cursor: null });
    expect(aws.commands).toEqual([]);
  });
});

describe("how the Regions stand", () => {
  test("one good Region beside a refused one stays good for ten runs, and the run says it failed", async () => {
    threeRegions();
    withRegions(EU, US);
    aws.region(US).refuse = "AccessDeniedException";
    for (let i = 0; i < 10; i += 1) {
      const got = await run();
      expect(String(got)).toContain(
        "GuardDuty detectors in us-east-1: AWS error AccessDeniedException",
      );
    }
    expect(state(1)).toBe("open");
    expect(report()).toEqual([
      { name: EU, state: "read" },
      { name: US, state: "not_allowed" },
    ]);
  });

  test("a Region that failed once does not fail the run while another was read", async () => {
    withRegions(EU, US);
    aws.region(US).refuse = "InternalServerErrorException";
    expect(await run()).toMatchObject({ itemsUpserted: 0 });
    expect(report()[1]).toEqual({ name: US, state: "failed" });
  });

  test("no Region that could be read fails the run", async () => {
    withRegions(EU, US);
    aws.region(EU).refuse = "InternalServerErrorException";
    aws.region(US).detector = null;
    expect(String(await run())).toContain("AWS error InternalServerErrorException");
  });

  test("GuardDuty that is on nowhere is said, not taken for quiet", async () => {
    withRegions(EU, US);
    aws.region(EU).detector = null;
    aws.region(US).detector = null;
    expect(await run()).toMatchObject({
      message: "GuardDuty is not switched on in any of the Regions asked",
    });
    expect(report().map((r) => r.state)).toEqual(["no_detector", "no_detector"]);
  });

  test("on in one Region and off in another is no failure", async () => {
    withRegions(EU, US);
    aws.region(US).detector = null;
    expect(await run()).toMatchObject({ itemsUpserted: 0 });
  });

  test("after two minutes no further Region is begun, and the next run goes on there", async () => {
    withRegions(EU, US, "ap-south-1");
    aws.instead = (args) => {
      if (args[1] === "list-detectors") now += 70_000;
      return undefined;
    };
    await run();
    expect(regionsRead()).toEqual([EU, US]);
    expect(report()[2]).toEqual({ name: "ap-south-1", state: "not_read_yet" });
    await run();
    expect(regionsRead()[0]).toBe("ap-south-1");
  });
});

describe("threats nobody watches any more", () => {
  beforeEach(async () => {
    threeRegions();
    withRegions(EU, US);
    await run();
    expect([1, 2].map(state)).toEqual(["open", "open"]);
  });

  test("a Region taken out of the settings, and put back", async () => {
    withRegions(EU);
    await run();
    expect([1, 2].map(state)).toEqual(["open", "not_watched"]);
    expect(ctx.storedThreat(findingId(2))?.closedAtMs).toBe(now);
    withRegions(EU, US);
    await run();
    expect(ctx.storedThreat(findingId(2))).toMatchObject({ state: "open", closedAtMs: null });
  });

  test("GuardDuty switched off in a Region", async () => {
    aws.region(US).detector = null;
    now += 60 * MINUTE;
    await run();
    expect([1, 2].map(state)).toEqual(["open", "not_watched"]);
  });

  test("another account: its detectors differ, so the old threats are closed", async () => {
    cursor = null;
    for (const name of [EU, US]) {
      aws.region(name).detector = `ee${name.length}`;
      aws.region(name).findings.clear();
    }
    await run();
    expect([1, 2].map(state)).toEqual(["not_watched", "not_watched"]);
  });

  test("a cleared cursor and a Region that was not reached: nothing there is closed", async () => {
    cursor = null;
    aws.instead = (args) => {
      if (args[1] === "list-detectors") now += 130_000;
      return undefined;
    };
    await run();
    expect(regionsRead()).toEqual([EU]);
    expect([1, 2].map(state)).toEqual(["open", "open"]);
  });

  test.each(["AccessDeniedException", "InternalServerErrorException"])(
    "a cleared cursor and a Region that answers %s: nothing there is closed",
    async (code) => {
      cursor = null;
      aws.region(US).refuse = code;
      await run();
      expect([1, 2].map(state)).toEqual(["open", "open"]);
    },
  );

  test("the profile's own Region measures every stored threat by its one detector", async () => {
    withRegions();
    await run();
    expect([1, 2, 3].map(state)).toEqual(["not_watched", "not_watched", "open"]);
  });

  test("the profile's own Region refused: nothing is closed", async () => {
    withRegions();
    aws.region(OWN_REGION).refuse = "AccessDeniedException";
    await run();
    expect([1, 2].map(state)).toEqual(["open", "open"]);
  });

  test("hundreds of them at once", async () => {
    aws.put(
      US,
      ...Array.from({ length: 700 }, (_, i) => finding({ id: findingId(100 + i), region: US })),
    );
    cursor = null;
    await run();
    withRegions(EU);
    await run();
    expect(ctx.openThreatDetectors()).toEqual([{ detectorId: DETECTOR, region: EU }]);
  });
});

describe("switched off", () => {
  test.each<[string, StrictConfig<AwsSecurityConfig>, RegExp]>([
    [
      "off",
      { kind: "ok", config: { guardduty: false, security_hub: false, regions: [] } },
      /does not turn GuardDuty on/,
    ],
    ["refused", { kind: "error", message: "no such key" }, /refused: no such key/],
  ])("%s: the reason, before any command, and it is known as ours", async (_name, c, reason) => {
    config = c;
    const why = await syncable.preflight?.();
    expect(why).toMatch(reason);
    expect(isAwsSecurityRefusal(why)).toBe(true);
    await expect(syncable.sync(ctx, null)).rejects.toThrow(reason);
    expect(aws.commands).toEqual([]);
  });

  test("the owner's own pause is not ours", () => {
    expect(isAwsSecurityRefusal("paused by the owner")).toBe(false);
    expect(isAwsSecurityRefusal(null)).toBe(false);
  });

  test("on: nothing in the way", async () => {
    expect(await syncable.preflight?.()).toBeNull();
  });
});

test("stopped in the middle of a command, nothing is written afterwards", async () => {
  aws.put(OWN_REGION, finding());
  let stopped: Promise<void> | undefined;
  aws.instead = (args) => {
    if (args[1] === "get-findings") stopped = syncable.stop();
    return undefined;
  };
  expect(await run()).toMatchObject({ cursor: null, itemsUpserted: 0 });
  await stopped;
  expect(state(1)).toBeUndefined();
  aws.instead = () => undefined;
  expect(await run()).toMatchObject({ cursor: null, itemsUpserted: 0 });
  expect(aws.commands).toEqual([]);
});
