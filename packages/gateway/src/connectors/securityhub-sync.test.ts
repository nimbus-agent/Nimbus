import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AwsSecurityConfig } from "../config/aws-security-toml.ts";
import type { StrictConfig } from "../config/strict-section.ts";
import { LocalIndex } from "../index/local-index.ts";
import { type SyncContext, SyncRequestFailedError, type SyncResult } from "../sync/types.ts";
import type { AwsLimits, awsCallOf } from "./_lib/aws-cli.ts";
import { createStubVault, syncTestContext } from "./connector-sync-test-helpers.ts";
import { type HubRegionReport, hubRegions } from "./securityhub/hub-region-state.ts";
import {
  FakeSecurityHub,
  NOT_SUBSCRIBED,
  OWN_REGION,
  refusal,
} from "./securityhub/testing/fake-securityhub.ts";
import { check, findingArn, vulnerability } from "./securityhub/testing/hub-findings.ts";
import { createSecurityHubSyncable, type SecurityHubSyncable } from "./securityhub-sync.ts";

const START = Date.parse("2026-12-30T09:00:00Z");
const MINUTE = 60_000;
const EU = "eu-west-1";
const US = "us-east-1";
const AWS_KEYS = {
  "aws.access_key_id": "id",
  "aws.secret_access_key": "word",
  "aws.default_region": OWN_REGION,
};
const DENIED = refusal("AccessDeniedException");
const BROKEN = "Could not connect to the endpoint URL";

let db: Database;
let ctx: SyncContext;
let hub: FakeSecurityHub;
let now: number;
let config: StrictConfig<AwsSecurityConfig>;
let cursor: string | null;
let syncable: SecurityHubSyncable;
let limits: AwsLimits[];
let written: string[];

const withRegions = (...regions: string[]) => {
  config = { kind: "ok", config: { guardduty: false, security_hub: true, regions } };
};
function contextOf(keys: Record<string, string>): SyncContext {
  const made = syncTestContext(db, createStubVault(keys), "securityhub");
  const upsertItem: SyncContext["upsertItem"] = (row) => {
    written.push(row.externalId);
    made.upsertItem(row);
  };
  return { ...made, upsertItem };
}

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  written = [];
  ctx = contextOf(AWS_KEYS);
  hub = new FakeSecurityHub();
  now = START;
  cursor = null;
  limits = [];
  withRegions(EU);
  const awsCall: typeof awsCallOf = () => (args, l) => {
    limits.push(l);
    return hub.run(args);
  };
  syncable = createSecurityHubSyncable({ config: () => config, awsCall, now: () => now });
});
afterEach(() => db.close());

/** One run, an hour after the last one. */
async function run(): Promise<SyncResult> {
  now += 60 * MINUTE;
  hub.commands.length = 0;
  written = [];
  const result = await syncable.sync(ctx, cursor);
  cursor = result.cursor;
  return result;
}

/** A run that fails, with what it says and the cursor it leaves. */
async function failedRun(): Promise<string> {
  const error: unknown = await run().then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof SyncRequestFailedError)) throw new Error(`no failure: ${String(error)}`);
  cursor = error.resumeCursor ?? cursor;
  return error.message;
}

const regions = (...names: string[]): readonly HubRegionReport[] =>
  hubRegions(cursor, names.length === 0 ? [EU] : names, now);
const states = (...names: string[]) => regions(...names).map((r) => r.state);
const ids = (): string[] =>
  db
    .query<{ id: string }, []>("SELECT external_id AS id FROM item ORDER BY external_id")
    .all()
    .map((r) => r.id);
const readRegionOf = (id: string): unknown =>
  db
    .query<{ r: unknown }, [string]>(
      "SELECT json_extract(metadata, '$.read_region') AS r FROM item WHERE external_id = ?",
    )
    .get(id)?.r;
const many = (n: number, from: number, over: Record<string, unknown> = {}) =>
  Array.from({ length: n }, (_, i) => check(from + i, over));
const LABEL = (Label: string) => ({ Severity: { Label } });

describe("one Region", () => {
  test("open checks and vulnerabilities from medium up, and nothing else", async () => {
    hub.put(
      EU,
      check(1),
      check(2, LABEL("MEDIUM")),
      check(3, LABEL("LOW")),
      check(4, { Compliance: { Status: "PASSED" } }),
      check(5, { Workflow: { Status: "SUPPRESSED" } }),
      check(6, { RecordState: "ARCHIVED" }),
      check(7, { Workflow: { Status: "NOTIFIED" } }),
      vulnerability(8),
    );
    const { itemsUpserted } = await run();
    expect(itemsUpserted).toBe(4);
    expect(ids().map((id) => Number(id.slice(-8)))).toEqual([8, 1, 2, 7]);
    expect(states()).toEqual(["read"]);
    expect(hub.commands).toHaveLength(6);
    expect(limits[0]).toEqual({ timeoutMs: 60_000, maxStdoutBytes: 32 * 1024 * 1024 });
  });

  test("a second run writes nothing, a changed finding is written alone", async () => {
    hub.put(EU, ...many(150, 1), vulnerability(900));
    await run();
    expect(written).toHaveLength(151);
    // Security Hub checks everything again and stamps it anew.
    hub.put(EU, ...many(150, 1, { UpdatedAt: "2026-12-30T10:00:00Z" }));
    await run();
    expect(written).toEqual([]);
    hub.put(EU, check(7, { Title: "Another title" }));
    await run();
    expect(written).toEqual([findingArn(7)]);
  });

  test("what is no longer open goes", async () => {
    hub.put(EU, check(1), check(2));
    await run();
    hub.put(EU, check(1, { Compliance: { Status: "PASSED" } }));
    await run();
    expect(ids()).toEqual([findingArn(2)]);
  });

  test("a finding of both sorts is stored once", async () => {
    hub.put(EU, vulnerability(1, { Compliance: { Status: "FAILED" } }));
    expect((await run()).itemsUpserted).toBe(1);
  });

  test("2,000 are taken, the worst first; what was cut is said and not asked for", async () => {
    hub.put(EU, ...many(5, 1, LABEL("CRITICAL")), ...many(2100, 100), check(9000, LABEL("MEDIUM")));
    await run();
    expect(ids()).toHaveLength(2000);
    expect(ids()).toContain(findingArn(1));
    expect(regions()).toMatchObject([{ state: "cut", lowestWhole: "critical" }]);
    expect(hub.commands.some((c) => c.join(" ").includes("MEDIUM"))).toBe(false);
  });

  test("exactly 2,000 are not cut", async () => {
    hub.put(EU, ...many(2000, 1, LABEL("CRITICAL")));
    await run();
    expect(regions()).toMatchObject([{ state: "read", lowestWhole: "medium" }]);
  });

  test("too many critical ones: not even those were read whole", async () => {
    hub.put(EU, ...many(2001, 1, LABEL("CRITICAL")));
    await run();
    expect(regions()).toMatchObject([{ state: "cut", lowestWhole: null }]);
  });

  test("samples are left out, and 3,000 looked at end the turn", async () => {
    hub.put(EU, ...many(3100, 1, { Sample: true }), check(5000, LABEL("MEDIUM")));
    await run();
    expect(ids()).toEqual([]);
    expect(regions()).toMatchObject([{ state: "cut", lowestWhole: "critical" }]);
    expect(hub.commands.length).toBeLessThan(35);
  });

  test("a damaged token fails the Region: what the page held is taken, and nothing goes", async () => {
    hub.put(EU, check(1, LABEL("MEDIUM")));
    await run();
    hub.instead = (args) =>
      args.join(" ").includes("HIGH")
        ? { ok: true, text: JSON.stringify({ Findings: [check(2)], NextToken: "--debug" }) }
        : undefined;
    await expect(run()).rejects.toThrow(`Security Hub findings in ${EU}`);
    expect(ids()).toEqual([findingArn(1), findingArn(2)]);
  });

  test("one that became unreadable stays as it was, and is counted", async () => {
    hub.put(EU, check(1), check(2));
    await run();
    hub.put(EU, check(1, { Title: "" }));
    await run();
    expect(ids()).toEqual([findingArn(1), findingArn(2)]);
    expect(regions()).toMatchObject([{ state: "unreadable", unreadable: 1 }]);
  });

  test("cut wins over unreadable, and both are remembered", async () => {
    hub.put(EU, check(1, { ...LABEL("CRITICAL"), Title: "" }), ...many(2100, 100));
    await run();
    expect(regions()).toMatchObject([{ state: "cut", lowestWhole: "critical", unreadable: 1 }]);
  });
});

describe("what goes and what stays", () => {
  test("a Region that fails or refuses in the middle keeps everything", async () => {
    hub.put(EU, check(1), check(2, LABEL("MEDIUM")));
    await run();
    for (const stderr of [BROKEN, DENIED]) {
      hub.remove(EU, check(1));
      hub.instead = (args) =>
        args.join(" ").includes("MEDIUM") ? { ok: false, text: "", stderr } : undefined;
      expect(await failedRun()).toContain(`Security Hub findings in ${EU}`);
      expect(ids()).toEqual([findingArn(1), findingArn(2)]);
    }
    expect(regions()).toMatchObject([{ state: "not_allowed", readMs: START + 60 * MINUTE }]);
  });

  test("the profile's own Region too, and it is swept when it is read", async () => {
    withRegions();
    hub.put(OWN_REGION, check(1), check(2));
    await run();
    expect(readRegionOf(findingArn(1))).toBe("profile");
    hub.region(OWN_REGION).refuse = BROKEN;
    await failedRun();
    expect(ids()).toHaveLength(2);
    hub.region(OWN_REGION).refuse = null;
    hub.remove(OWN_REGION, check(1));
    await run();
    expect(ids()).toEqual([findingArn(2)]);
    expect(hubRegions(cursor, [], now)).toMatchObject([{ name: OWN_REGION, state: "read" }]);
  });

  test("without a stored Region the AWS settings are asked for its name", async () => {
    withRegions();
    ctx = contextOf({ "aws.profile": "work" });
    await run();
    expect(hub.commands[0]).toEqual(["configure", "get", "region"]);
  });

  test("a Region where Security Hub was switched off, or that left the settings, keeps nothing", async () => {
    withRegions(EU, US);
    hub.put(EU, check(1));
    hub.put(US, check(2), check(3));
    await run();
    hub.region(US).refuse = NOT_SUBSCRIBED;
    await run();
    expect(ids()).toEqual([findingArn(1)]);
    expect(states(EU, US)).toEqual(["read", "not_enabled"]);
    withRegions(US);
    hub.region(US).refuse = BROKEN;
    await failedRun();
    expect(ids()).toEqual([]);
  });

  test("a Region that collects another one: each finding once, and no writes to and fro", async () => {
    withRegions(EU, US);
    hub.put(EU, check(1), check(2));
    hub.put(US, check(1));
    await run();
    expect(written).toEqual([findingArn(1), findingArn(2)]);
    await run();
    expect(written).toEqual([]);
    expect(readRegionOf(findingArn(1))).toBe(EU);
    withRegions(US);
    await run();
    expect(ids()).toEqual([findingArn(1)]);
    expect(readRegionOf(findingArn(1))).toBe(US);
  });

  test("two accounts in one Region are two findings", async () => {
    const other = findingArn(1).replace("123456789012", "210987654321");
    hub.put(EU, check(1), check(1, { Id: other, AwsAccountId: "210987654321" }));
    await run();
    expect(ids()).toHaveLength(2);
  });
});

describe("the run", () => {
  test("one refused Region fails it, the others are read all the same", async () => {
    withRegions(EU, US);
    hub.region(EU).refuse = DENIED;
    hub.put(US, check(1));
    expect(await failedRun()).toContain(EU);
    expect(ids()).toHaveLength(1);
    expect(states(EU, US)).toEqual(["not_allowed", "read"]);
  });

  test("a passing failure of one Region does not", async () => {
    withRegions(EU, US);
    hub.region(EU).refuse = BROKEN;
    await run();
    expect(states(EU, US)).toEqual(["failed", "read"]);
  });

  test("Security Hub on nowhere is a failure that says so", async () => {
    hub.region(EU).refuse = NOT_SUBSCRIBED;
    expect(await failedRun()).toBe("Security Hub is not switched on in any of the Regions asked");
  });

  test("after ten minutes no further Region is begun; the next run begins there", async () => {
    withRegions(EU, US);
    const answer = hub.instead;
    hub.instead = (args) => {
      now += 2 * MINUTE;
      return answer(args);
    };
    await run();
    expect(states(EU, US)).toEqual(["read", "not_read_yet"]);
    await run();
    expect(states(EU, US)).toEqual(["read", "read"]);
    expect(hub.commands[0]).toContain(US);
  });

  test("a stop in the middle writes nothing afterwards", async () => {
    hub.put(EU, check(1), vulnerability(2));
    const done: Promise<void>[] = [];
    hub.instead = () => {
      if (done.length === 0) done.push(syncable.stop());
      return undefined;
    };
    await run().catch(() => undefined);
    await done[0];
    expect(ids()).toEqual([]);
  });

  test("switched off, or a mistake in the section: nothing is asked", async () => {
    expect(syncable.preflight?.()).toBeNull();
    config = { kind: "ok", config: { guardduty: true, security_hub: false, regions: [] } };
    expect(syncable.preflight?.()).toBe("[aws_security] does not turn Security Hub on");
    await expect(run()).rejects.toThrow("does not turn Security Hub on");
    config = { kind: "error", message: "x" };
    expect(syncable.preflight?.()).toBe("[aws_security] in nimbus.toml is refused: x");
    expect(hub.commands).toEqual([]);
  });

  test("without AWS credentials nothing is asked and nothing is forgotten", async () => {
    await run();
    const before = cursor;
    ctx = contextOf({});
    expect((await run()).cursor).toBe(before);
    expect(hub.commands).toEqual([]);
  });
});
