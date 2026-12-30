import { describe, expect, test } from "bun:test";
import { SyncRequestFailedError } from "../../sync/types.ts";
import {
  carryRegions,
  isAwsSecurityRefusal,
  readInTurn,
  regionsToRead,
  runFailure,
  turnOrder,
  withOwnName,
} from "./aws-security-run.ts";

type Memory = {
  readonly region: string | null;
  readonly state: string;
  readonly attemptMs: number | null;
  readonly name: string | null;
};
const unread = (region: string | null): Memory => ({
  region,
  state: "not_read_yet",
  attemptMs: null,
  name: region,
});
const region = (over: Partial<Memory> = {}): Memory => ({
  ...unread("eu-west-1"),
  state: "read",
  attemptMs: 10,
  ...over,
});

describe("carryRegions", () => {
  test("keeps what is known, in the order of the settings, and forgets what is no longer named", () => {
    const eu = region();
    const us = region({ region: "us-east-1" });
    expect(carryRegions([us, eu], ["eu-west-1", "ap-south-1"], unread)).toEqual([
      eu,
      unread("ap-south-1"),
    ]);
  });

  test("no Region named is the profile's own", () => {
    expect(carryRegions(null, [], unread)).toEqual([unread(null)]);
    const own = region({ region: null });
    expect(carryRegions([own, region()], [], unread)).toEqual([own]);
  });
});

test("the Region tried longest ago comes first, one never tried before all", () => {
  const at = (name: string, attemptMs: number | null) => region({ region: name, attemptMs });
  expect(
    turnOrder([at("a", 5), at("b", null), at("c", 1), at("d", null)]).map((r) => r.region),
  ).toEqual(["b", "d", "c", "a"]);
});

describe("withOwnName", () => {
  const never = (): Promise<string | null> => Promise.reject(new Error("not to be asked"));
  const own = region({ region: null, name: "eu-west-1" });

  test("named Regions are left alone", async () => {
    expect(await withOwnName([region()], undefined, never, unread)).toEqual([region()]);
  });

  test("the stored Region comes first, then the one in the AWS settings", async () => {
    expect(await withOwnName([own], "eu-west-1", never, unread)).toEqual([own]);
    const asked = await withOwnName([unread(null)], undefined, async () => "us-east-1", unread);
    expect(asked).toEqual([{ ...unread(null), name: "us-east-1" }]);
  });

  test("another Region than before is read afresh; no name, or one that is none, forgets nothing", async () => {
    expect(await withOwnName([own], "us-east-1", never, unread)).toEqual([
      { ...unread(null), name: "us-east-1" },
    ]);
    for (const name of ["--debug", ""]) {
      expect(await withOwnName([own], name, never, unread)).toEqual([{ ...own, name: null }]);
    }
  });
});

describe("a run", () => {
  const OFF = { state: "off", everywhere: "on nowhere" };
  const failed = (text: string) => new SyncRequestFailedError(text);
  const turn = (state: string, error: SyncRequestFailedError | null = null) => ({
    after: region({ state }),
    error,
  });

  test("goes from Region to Region until its time is over", async () => {
    const start = [region({ region: "a", attemptMs: 3 }), region({ region: "b", attemptMs: 1 })];
    let left = 1;
    const { memory, turns } = await readInTurn(
      start,
      () => left-- > 0,
      async (r) => ({ after: { ...r, state: "cut" }, error: null }),
    );
    expect(turns).toHaveLength(1);
    expect(memory.map((r) => r.state)).toEqual(["read", "cut"]);
  });

  test.each([
    ["one was read", [turn("read"), turn("failed", failed("x"))], null],
    ["one was refused", [turn("read"), turn("not_allowed", failed("no"))], "no"],
    ["none was read", [turn("off"), turn("failed", failed("x"))], "x"],
    ["it is switched on nowhere", [turn("off")], "on nowhere"],
  ])("%s", (_name, turns, message) => {
    expect(runFailure(turns, OFF)).toBe(message);
  });
});

test("the reasons for a pause are recognised, and no other text", () => {
  const config = { guardduty: false, security_hub: false, regions: [] };
  const reasons = [
    regionsToRead({ kind: "ok", config }, "guardduty"),
    regionsToRead({ kind: "ok", config: { ...config, guardduty: true } }, "security_hub"),
    regionsToRead({ kind: "error", message: "x" }, "guardduty"),
  ];
  for (const reason of reasons) expect(isAwsSecurityRefusal(String(reason))).toBe(true);
  for (const other of [null, undefined, "", "paused by the owner"]) {
    expect(isAwsSecurityRefusal(other)).toBe(false);
  }
});
