import { describe, expect, test } from "bun:test";
import { SyncRequestFailedError } from "../../sync/types.ts";
import { GuarddutyError, guarddutyClient } from "./guardduty-client.ts";
import { DETECTOR, findingId } from "./testing/findings.ts";

type Answer = { ok: boolean; text: string; stderr?: string };

function client(...answers: Answer[]) {
  const seen: string[][] = [];
  const guardduty = guarddutyClient((args) => {
    seen.push(args);
    const next = answers.shift();
    if (next === undefined) throw new Error("one command too many");
    return Promise.resolve(next);
  });
  return { guardduty, seen };
}
const json = (v: unknown): Answer => ({ ok: true, text: JSON.stringify(v) });
const refused = (code: string): Answer => ({
  ok: false,
  text: "",
  stderr: `\nAn error occurred (${code}) when calling the ListFindings operation: User: arn:aws:iam::123456789012:user/dana is not authorized\n`,
});
const IDS = [findingId(1), findingId(2)];

async function failure(call: Promise<unknown>): Promise<GuarddutyError> {
  const error: unknown = await call.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof GuarddutyError)) throw new Error(`not a GuarddutyError: ${String(error)}`);
  return error;
}

describe("the commands", () => {
  test("asks for the detector, in the Region given or in the profile's own", async () => {
    const { guardduty, seen } = client(
      json({ DetectorIds: [DETECTOR] }),
      json({ DetectorIds: [] }),
    );
    expect(await guardduty.detector("eu-west-1")).toBe(DETECTOR);
    expect(await guardduty.detector(null)).toBeNull();
    expect(seen).toEqual([
      ["guardduty", "list-detectors", "--region", "eu-west-1"],
      ["guardduty", "list-detectors"],
    ]);
  });

  test("asks for the open ones, the worst first", async () => {
    const { guardduty, seen } = client(json({ FindingIds: IDS, NextToken: "more" }));
    expect(await guardduty.findingIds("eu-west-1", DETECTOR, { kind: "open" }, 3000)).toEqual({
      ids: IDS,
      cut: true,
    });
    const [args = []] = seen;
    expect(args.slice(0, 3)).toEqual(["guardduty", "list-findings", "--cli-input-json"]);
    expect(JSON.parse(args[3] ?? "")).toEqual({
      DetectorId: DETECTOR,
      FindingCriteria: { Criterion: { "service.archived": { Equals: ["false"] } } },
      SortCriteria: { AttributeName: "severity", OrderBy: "DESC" },
    });
    expect(args.slice(4)).toEqual(["--max-items", "3000", "--region", "eu-west-1"]);
  });

  test("asks for what changed since, archived or not, with the 64-bit comparison", async () => {
    const { guardduty, seen } = client(json({ FindingIds: [] }));
    const query = { kind: "changed", sinceMs: 1_798_617_600_000 } as const;
    expect(await guardduty.findingIds(null, DETECTOR, query, 1000)).toEqual({
      ids: [],
      cut: false,
    });
    expect(JSON.parse(seen[0]?.[3] ?? "")).toEqual({
      DetectorId: DETECTOR,
      FindingCriteria: { Criterion: { updatedAt: { GreaterThanOrEqual: 1_798_617_600_000 } } },
    });
  });

  test("asks which of some ids are open, or are there at all", async () => {
    const { guardduty, seen } = client(json({ FindingIds: [] }), json({ FindingIds: [] }));
    await guardduty.findingIds(null, DETECTOR, { kind: "ids", ids: IDS, openOnly: true }, 100);
    await guardduty.findingIds(null, DETECTOR, { kind: "ids", ids: IDS, openOnly: false }, 100);
    expect(seen.map((a) => JSON.parse(a[3] ?? "").FindingCriteria.Criterion)).toEqual([
      { id: { Equals: IDS }, "service.archived": { Equals: ["false"] } },
      { id: { Equals: IDS } },
    ]);
  });

  test("fetches findings by id", async () => {
    const { guardduty, seen } = client(json({ Findings: [{ Id: "1" }] }));
    expect(await guardduty.findings("eu-west-1", DETECTOR, IDS)).toEqual([{ Id: "1" }]);
    const [args = []] = seen;
    expect(args.slice(0, 3)).toEqual(["guardduty", "get-findings", "--cli-input-json"]);
    expect(JSON.parse(args[3] ?? "")).toEqual({ DetectorId: DETECTOR, FindingIds: IDS });
    expect(args.slice(4)).toEqual(["--region", "eu-west-1"]);
  });

  test("the profile's Region, or null for anything that is none", async () => {
    const said = async (text: string, ok = true) => {
      const { guardduty, seen } = client({ ok, text });
      const region = await guardduty.profileRegion();
      expect(seen).toEqual([["configure", "get", "region"]]);
      return region;
    };
    expect(await said("eu-west-1\r\n")).toBe("eu-west-1");
    expect(await said("")).toBeNull();
    expect(await said("eu-west-1", false)).toBeNull();
    expect(await said("--debug")).toBeNull();
    expect(await said("eu-west-1\neu-west-2")).toBeNull();
  });
});

describe("nothing but a checked id or Region becomes an argument", () => {
  test.each<[string, (c: ReturnType<typeof guarddutyClient>) => Promise<unknown>]>([
    ["Region", (c) => c.detector("--debug")],
    ["detector", (c) => c.findingIds(null, "file://x", { kind: "open" }, 1)],
    ["finding", (c) => c.findings(null, DETECTOR, ["a b"])],
    [
      "id in a query",
      (c) => c.findingIds(null, DETECTOR, { kind: "ids", ids: ["-x"], openOnly: true }, 1),
    ],
  ])("%s", async (_name, call) => {
    const { guardduty, seen } = client(json({}));
    expect((await failure(call(guardduty))).state).toBe("failed");
    expect(seen).toEqual([]);
  });
});

describe("an answer that is none", () => {
  test.each([
    ["AccessDeniedException", "not_allowed"],
    ["AccessDenied", "not_allowed"],
    ["UnauthorizedOperation", "not_allowed"],
    ["UnrecognizedClientException", "not_allowed"],
    ["ExpiredTokenException", "failed"],
    ["InternalServerErrorException", "failed"],
  ] as const)("AWS error %s is %s", async (code, state) => {
    const { guardduty } = client(refused(code));
    const got = await failure(guardduty.detector("eu-west-1"));
    expect(got.state).toBe(state);
    expect(got.error).toBeInstanceOf(SyncRequestFailedError);
    expect(got.error.message).toBe(`GuardDuty detectors in eu-west-1: AWS error ${code}`);
  });

  test.each<[string, string]>([
    ["nothing", ""],
    ["broken JSON", '{"FindingIds": ["dana'],
    ["an array", '["dana"]'],
    ["no list", '{"NextToken": "dana"}'],
    ["a list of something else", '{"FindingIds": [{"dana": 1}], "Findings": 1, "DetectorIds": 1}'],
    ["a hostile id", '{"FindingIds": ["--dana"], "Findings": {}, "DetectorIds": ["--dana"]}'],
  ])("%s is a failure that quotes none of it", async (_name, text) => {
    const answer = { ok: true, text };
    const { guardduty } = client(answer, answer, answer);
    for (const call of [
      () => guardduty.detector(null),
      () => guardduty.findingIds(null, DETECTOR, { kind: "open" }, 1),
      () => guardduty.findings(null, DETECTOR, IDS),
    ]) {
      const got = await failure(call());
      expect(got.state).toBe("failed");
      expect(`${got.message}${got.error.message}`).not.toContain("dana");
      expect(got.error.message).toStartWith("GuardDuty ");
    }
  });

  test("a command that could not run at all has no error code", async () => {
    const { guardduty } = client({
      ok: false,
      text: "",
      stderr: "aws: not found in C:/Users/dana",
    });
    expect((await failure(guardduty.detector(null))).error.message).toBe(
      "GuardDuty detectors in the profile's own Region: the aws command failed",
    );
  });
});
