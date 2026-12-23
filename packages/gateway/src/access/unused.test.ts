/** The rules of I72 as a table: what is called unused, and everything that must not be. */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type Account,
  allow,
  arn,
  type Harness,
  harness,
  START,
  type Use,
} from "./testing/access-sync.test-helpers.ts";
import { DAY_MS, relevantUse } from "./unused.ts";

let h: Harness | undefined;
afterEach(() => h?.db.close());

const ROLE = arn("role/app");
const POLICY = arn("policy/p");
const NEVER: Use = { s3: null };

/** One role with one managed policy, watched for 31 days. */
async function watched(document: unknown, use: Use, more: Partial<Account> = {}): Promise<Harness> {
  h = harness(
    {
      roles: [{ name: "app", attached: ["p"] }],
      policies: [{ name: "p", document }],
      ...more,
    },
    { [POLICY]: use },
  );
  await h.syncFor(31);
  return h;
}
const found = (x: Harness, key = POLICY) =>
  x.policy(key)?.findings.map((f) => `${f.statement} ${f.rule} ${f.entry}`);

describe("found", () => {
  test("every action of a service nobody used, a wildcard too", async () => {
    const x = await watched(allow(["s3:GetObject", "s3:Put*", "S3:*"]), NEVER);
    expect(found(x)).toEqual(["0 service S3:*", "0 service s3:GetObject", "0 service s3:Put*"]);
  });

  test("a tracked action nobody used, while the service is in use", async () => {
    const x = await watched(allow(["s3:PutBucketAcl", "s3:CreateBucket"]), {});
    x.use = { [POLICY]: { s3: x.now, "s3:PutBucketAcl": null, "s3:CreateBucket": x.now } };
    await x.sync();
    expect(found(x)).toEqual(["0 action s3:PutBucketAcl"]);
    expect(x.policy(POLICY)?.unknown).toBe(0);
  });

  test("the last use is told, and one in the period counts as use", async () => {
    const x = await watched(allow("s3:GetObject"), {});
    const last = x.now - 40 * DAY_MS;
    x.use = { [POLICY]: { s3: last } };
    await x.sync();
    expect(x.policy(POLICY)?.findings[0]?.lastUsedAt).toBe(last);
    x.use = { [POLICY]: { s3: x.now - 29 * DAY_MS } };
    await x.sync();
    expect(found(x)).toEqual([]);
  });

  test("an inline policy, from its role's or user's own report", async () => {
    h = harness(
      {
        roles: [{ name: "app", inline: { a: allow("s3:Get*"), b: allow("sqs:*") } }],
        users: [{ name: "app", inline: { a: allow("s3:Get*") } }],
      },
      { [ROLE]: { s3: null, sqs: null }, [arn("user/app")]: { s3: START + 30 * DAY_MS } },
    );
    await h.syncFor(31);
    expect(found(h, `${ROLE}#a`)).toEqual(["0 service s3:Get*"]);
    expect(found(h, `${ROLE}#b`)).toEqual(["0 service sqs:*"]);
    expect(found(h, `${arn("user/app")}#a`)).toEqual([]);
  });

  test("the statement each entry is in", async () => {
    const x = await watched(
      { Statement: [...allow("ec2:*").Statement, ...allow("s3:*").Statement] },
      { s3: null, ec2: null },
    );
    expect(found(x)).toEqual(["0 service ec2:*", "1 service s3:*"]);
  });
});

describe("never found in a statement", () => {
  test.each([
    ["Deny", { Statement: { Effect: "Deny", Action: "s3:*", Resource: "*" } }],
    ["NotAction", { Statement: { Effect: "Allow", NotAction: "s3:*", Resource: "*" } }],
    ["NotResource", allow("s3:GetObject", { Resource: undefined, NotResource: "arn:x" })],
    ["*", allow("*")],
    ["*:*", allow("*:*")],
    ["a service pattern", allow("s3*:GetObject")],
    ["a one-character pattern", allow("s?:GetObject")],
    ["a service the report does not list", allow("sqs:SendMessage")],
    ["iam:PassRole", allow("iam:PassRole")],
    ["a pattern that covers iam:PassRole", allow(["iam:Pass*", "iam:*", "IAM:P?ssRole"])],
  ])("%s", async (_name, document) => {
    const x = await watched(document, { s3: null, iam: null, "iam:PassRole": null });
    expect(x.policy(POLICY)?.findings).toEqual([]);
  });

  test("an untracked action, and a pattern, of a service in use are unknown", async () => {
    const x = await watched(allow(["s3:GetObject", "s3:Get?bject", "s3:Put*"]), {});
    x.use = { [POLICY]: { s3: x.now } };
    await x.sync();
    expect(x.policy(POLICY)).toMatchObject({ findings: [], unknown: 3 });
  });
});

describe("a policy nothing is ever found in", () => {
  const roles = [{ name: "app", attached: ["p"] }];
  test.each([
    [
      "service_role",
      { roles: [...roles, { name: "x", path: "aws-service-role/", attached: ["p"] }] },
    ],
    ["service_role", { roles: [...roles, { name: "x", path: "aws-reserved/", attached: ["p"] }] }],
    ["group", { roles, groups: [{ name: "g", attached: ["p"] }] }],
    ["boundary", { roles: [...roles, { name: "x", boundary: "p" }] }],
    [
      "holders_unclear",
      { roles, policies: [{ name: "p", document: allow("s3:*"), attachments: 2 }] },
    ],
    ["unreadable", { roles, policies: [{ name: "p", document: "%7B" }] }],
    ["unattached", { roles: [{ name: "app" }] }],
  ] satisfies [string, Partial<Account>][])("%s", async (state, more) => {
    const x = await watched(allow("s3:*"), NEVER, more);
    expect(x.policy(POLICY)).toMatchObject({ state, findings: [], early: [] });
    expect(x.calls.some((c) => c.includes(`--arn=${POLICY}`))).toBe(false);
  });

  test("a group's own inline policy", async () => {
    h = harness({ groups: [{ name: "g", inline: { a: allow("s3:*") } }] });
    await h.syncFor(31);
    expect(h.policy(`${arn("group/g")}#a`)).toMatchObject({ state: "group", findings: [] });
  });

  test("one held by a role the owner ignores, from the moment the line is written", async () => {
    const x = await watched(allow("s3:*"), NEVER, {
      roles: [
        { name: "app", attached: ["p"] },
        { name: "break-glass-1", attached: ["p"], inline: { own: allow("s3:*") } },
      ],
    });
    expect(found(x)).toHaveLength(1);
    x.config = { ...x.config, ignore: [arn("role/break-glass*")] };
    expect(x.policy(POLICY)).toMatchObject({ state: "ignored", findings: [] });
    expect(x.policy(`${arn("role/break-glass-1")}#own`)?.state).toBe("ignored");
  });
});

describe("Nimbus watched the grant itself", () => {
  test("nothing is found before the days are over; what looks unused is told with its date", async () => {
    h = harness(
      {
        roles: [{ name: "app", attached: ["p"] }],
        policies: [{ name: "p", document: allow("s3:*") }],
      },
      { [POLICY]: NEVER },
    );
    const first = h.now;
    await h.syncFor(29);
    expect(h.policy(POLICY)).toMatchObject({
      findings: [],
      early: [{ entry: "s3:*" }],
      dueAt: first + 30 * DAY_MS,
    });
    h.config = { ...h.config, unusedDays: 60 };
    await h.syncFor(3);
    expect(found(h)).toEqual([]);
    h.config = { ...h.config, unusedDays: 30 };
    expect(found(h)).toHaveLength(1);
  });

  test("a use report from before the days were over is not enough", async () => {
    h = harness(
      {
        roles: [{ name: "app", attached: ["p"] }],
        policies: [{ name: "p", document: allow("s3:*") }],
      },
      { [POLICY]: NEVER },
    );
    await h.syncFor(29);
    h.now += DAY_MS + 1;
    expect(h.policy(POLICY)).toMatchObject({ state: "judged", findings: [] });
    await h.sync();
    expect(found(h)).toHaveLength(1);
  });

  const again = async (change: Account): Promise<Harness> => {
    const x = await watched(allow("s3:*"), NEVER);
    expect(found(x)).toHaveLength(1);
    x.account = change;
    await x.sync();
    return x;
  };
  const roles = [{ name: "app", attached: ["p"] }];
  const policies = [{ name: "p", document: allow("s3:*") }];
  test.each([
    ["an edited document", { roles, policies: [{ name: "p", document: allow(["s3:*", "a:b"]) }] }],
    ["a new holder", { roles: [...roles, { name: "new", attached: ["p"] }], policies }],
    [
      "a role made again under its name",
      { roles: [{ ...roles[0], name: "app", id: "2" }], policies },
    ],
    [
      "a policy made again under its name",
      { roles, policies: [{ ...policies[0], name: "p", id: "2", document: allow("s3:*") }] },
    ],
  ] satisfies [string, Account][])("%s starts the time again", async (_name, change) => {
    const x = await again(change);
    expect(found(x)).toEqual([]);
    expect(x.policy(POLICY)?.early).not.toEqual([]);
    await x.syncFor(31);
    expect(found(x)).not.toEqual([]);
  });

  test("a new inline policy on an old role starts its own time", async () => {
    h = harness({ roles: [{ name: "app", inline: { old: allow("s3:*") } }] }, { [ROLE]: NEVER });
    await h.syncFor(31);
    h.account = { roles: [{ name: "app", inline: { old: allow("s3:*"), new: allow("s3:*") } }] };
    await h.sync();
    expect(found(h, `${ROLE}#old`)).toHaveLength(1);
    expect(found(h, `${ROLE}#new`)).toEqual([]);
  });

  test.each([
    [7 * DAY_MS, 1],
    [7 * DAY_MS + 1, 0],
  ])("%d ms without an inventory leave %d found", async (gap, left) => {
    const x = await watched(allow("s3:*"), NEVER);
    x.now += gap;
    await x.sync();
    expect(found(x)).toHaveLength(left);
    await x.syncFor(31);
    expect(found(x)).toHaveLength(1);
  });

  test("the same document written another way does not", async () => {
    const x = await again({ roles, policies: [{ name: "p", document: allow(["S3:*"]) }] });
    expect(found(x)).toEqual(["0 service S3:*"]);
  });
});

describe("a Region IAM records no use in", () => {
  test("nothing is found while it is on; what is in use still is", async () => {
    const x = await watched(allow(["s3:PutBucketAcl", "sqs:*"]), {}, { regions: ["ca-west-1"] });
    x.use = { [POLICY]: { s3: x.now, "s3:PutBucketAcl": x.now, sqs: null } };
    await x.sync();
    expect(x.review().untrackedRegions).toEqual(["ca-west-1"]);
    expect(x.policy(POLICY)).toMatchObject({ findings: [], early: [], unknown: 1 });
    x.account = { ...x.account, regions: ["me-central-1"] };
    await x.sync();
    expect(x.review().untrackedRegions).toEqual([]);
    // What was used there left no trace, so the days are counted from here.
    expect(found(x)).toEqual([]);
    x.use = { [POLICY]: { s3: x.now + 31 * DAY_MS, "s3:PutBucketAcl": null, sqs: null } };
    await x.syncFor(29);
    expect(found(x)).toEqual([]);
    await x.syncFor(2);
    expect(found(x)).toEqual(["0 action s3:PutBucketAcl", "0 service sqs:*"]);
  });
});

test("the use of a role whose path holds # is never read as another role's", async () => {
  h = harness(
    {
      roles: [
        { name: "team", inline: { a: allow("s3:*") } },
        { name: "Reader", path: "team#ops/", inline: { a: allow("s3:*") } },
      ],
    },
    { [arn("role/team")]: NEVER },
  );
  await h.syncFor(31);
  expect(found(h, `${arn("role/team")}#a`)).toHaveLength(1);
  expect(h.policy(`${arn("role/team#ops/Reader")}#a`)).toMatchObject({
    state: "waiting",
    findings: [],
  });
});

describe("old answers say nothing", () => {
  test("an inventory older than two days", async () => {
    const x = await watched(allow("s3:*"), NEVER);
    x.now += 2 * DAY_MS - 1;
    expect(x.review().inventory).toBe("fresh");
    x.now += 1;
    expect(x.review()).toMatchObject({ inventory: "stale", policies: [] });
  });

  test("a report of exactly two days", async () => {
    const x = await watched(allow("s3:*"), NEVER);
    x.answers = (args) =>
      args[1] === "generate-service-last-accessed-details" ? { ok: false, text: "" } : undefined;
    await x.syncFor(1);
    x.now += DAY_MS - 1;
    expect(x.policy(POLICY)?.state).toBe("judged");
    x.now += 1;
    expect(x.policy(POLICY)?.state).toBe("waiting");
  });

  test("a report older than two days", async () => {
    const x = await watched(allow("s3:*"), NEVER);
    x.answers = (args) =>
      args[1] === "generate-service-last-accessed-details" ? { ok: false, text: "" } : undefined;
    await x.syncFor(3);
    expect(x.policy(POLICY)).toMatchObject({ state: "waiting", findings: [] });
  });
});

test("only the parts of a report that bear on an entry are kept", () => {
  const entry = (e: string) => ({
    statement: 0,
    entry: e,
    notResource: false,
    hasCondition: false,
  });
  const rows = ["s3:", "s3:getobject", "s3:putobject", "ec2:", "iam:"].map((k) => {
    const [service = "", action = ""] = k.split(":");
    return { service, action, lastUsedAt: null };
  });
  const kept = relevantUse([entry("S3:GetObject"), entry("iam:*"), entry("*")], rows);
  expect(kept.map((r) => `${r.service}:${r.action}`)).toEqual(["s3:", "s3:getobject"]);
});
