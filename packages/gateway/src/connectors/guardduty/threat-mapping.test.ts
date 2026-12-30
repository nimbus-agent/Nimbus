import { describe, expect, test } from "bun:test";
import {
  ACCESS_KEY,
  ACCOUNT,
  accessKeyResource,
  attackSequence,
  DETECTOR,
  finding,
  findingArn,
  findingId,
  remote,
  SESSION_KEY,
} from "./testing/findings.ts";
import { type MappedThreat, mapThreat, severityWord } from "./threat-mapping.ts";

const NOW = Date.parse("2026-12-30T09:00:00Z");
const ctx = { detectorId: DETECTOR, nowMs: NOW };

function mapped(raw: unknown, more: { priorClosedAtMs?: number | null } = {}): MappedThreat {
  const got = mapThreat(raw, { ...ctx, ...more });
  if (got === null || got === "sample") throw new Error(`mapped to ${String(got)}`);
  return got;
}
const meta = (raw: unknown) => mapped(raw).row.metadata ?? {};

describe("mapThreat", () => {
  test("the whole row, field by field", () => {
    const id = findingId(1);
    const url = `https://console.aws.amazon.com/guardduty/home?region=eu-west-1#/findings?search=id%3D${id}`;
    const title = "The EC2 instance i-0abc is communicating with a known mining pool.";
    expect(mapped(finding({ action: { NetworkConnectionAction: remote("81.2.69.7") } }))).toEqual({
      id,
      updatedMs: Date.parse("2026-12-30T08:00:00Z"),
      state: "open",
      row: {
        service: "guardduty",
        type: "threat",
        externalId: id,
        title,
        bodyPreview: title,
        url,
        canonicalUrl: url,
        modifiedAt: Date.parse("2026-12-30T07:55:00Z"),
        syncedAt: NOW,
        metadata: {
          arn: findingArn(id),
          detector_id: DETECTOR,
          finding_type: "CryptoCurrency:EC2/BitcoinTool.B!DNS",
          severity: "high",
          severity_score: 8,
          state: "open",
          account_id: ACCOUNT,
          region: "eu-west-1",
          resource_type: "Instance",
          resource_name: "i-0abc",
          resource_service: "payments",
          first_seen_ms: Date.parse("2026-12-30T05:00:00Z"),
          last_seen_ms: Date.parse("2026-12-30T07:55:00Z"),
          closed_at_ms: null,
          count: 7,
          sequence_arn: null,
          user_name: null,
          user_session: null,
          remote_ips: ["81.2.69.7"],
          access_key_last4: null,
        },
      },
    });
  });

  test.each<[string, Record<string, unknown>, string]>([
    ["instance", { InstanceDetails: { InstanceId: "i-1" } }, "i-1"],
    ["access key", accessKeyResource(), "Admin"],
    [
      "bucket before the key that read it",
      { ...accessKeyResource(), S3BucketDetails: [{ Name: "invoices" }, { Name: "other" }] },
      "invoices",
    ],
    [
      "EKS cluster before its instance",
      { EksClusterDetails: { Name: "prod" }, InstanceDetails: { InstanceId: "i-1" } },
      "prod",
    ],
    ["ECS cluster", { EcsClusterDetails: { Name: "web" } }, "web"],
    ["function", { LambdaDetails: { FunctionName: "resize" } }, "resize"],
    ["database", { RdsDbInstanceDetails: { DbInstanceIdentifier: "orders" } }, "orders"],
    ["limitless database", { RdsLimitlessDbDetails: { DbShardGroupIdentifier: "sh" } }, "sh"],
  ])("names the %s", (_name, resource, expected) => {
    expect(meta(finding({ resource }))["resource_name"]).toBe(expected);
  });

  test("a resource of a kind it does not know has no name", () => {
    expect(meta(finding({ resource: { ResourceType: "Quantum" } }))).toMatchObject({
      resource_type: "Quantum",
      resource_name: null,
      resource_service: null,
    });
  });

  test.each<[string, Record<string, unknown>]>([
    ["AwsApiCallAction", remote("81.2.69.7")],
    ["NetworkConnectionAction", remote("81.2.69.7")],
    ["KubernetesApiCallAction", remote("81.2.69.7")],
    ["RdsLoginAttemptAction", remote("81.2.69.7")],
    ["PortProbeAction", { PortProbeDetails: [remote("81.2.69.7")] }],
  ])("takes the remote address out of %s", (key, action) => {
    expect(meta(finding({ action: { [key]: action } }))["remote_ips"]).toEqual(["81.2.69.7"]);
  });

  test("keeps at most 20 addresses, no broken one and none twice", () => {
    const details = [
      remote("not an address"),
      { RemoteIpDetails: { IpAddressV6: "2606:4700::1111" } },
      ...Array.from({ length: 30 }, (_, i) => remote(`81.2.69.${String(i)}`)),
      remote("81.2.69.1"),
    ];
    const ips = meta(finding({ action: { PortProbeAction: { PortProbeDetails: details } } }))[
      "remote_ips"
    ] as string[];
    expect(ips).toHaveLength(20);
    expect(ips[0]).toBe("2606:4700::1111");
    expect(new Set(ips).size).toBe(20);
  });

  test("an address inside somebody's own network says nothing and is left out", () => {
    const probes = ["10.1.2.3", "127.0.0.1", "169.254.1.1", "::1", "81.2.69.9"].map(remote);
    const action = { PortProbeAction: { PortProbeDetails: probes } };
    expect(meta(finding({ action }))["remote_ips"]).toEqual(["81.2.69.9"]);
  });

  test("a person who assumed a role is named by the session, the key by its last four", () => {
    expect(meta(finding({ resource: accessKeyResource() }))).toMatchObject({
      user_name: "Admin",
      user_session: "dana@example.com",
      access_key_last4: "MPL3",
    });
    const user = accessKeyResource({ PrincipalId: "AIDAEXAMPLEID", AccessKeyId: "none" });
    expect(meta(finding({ resource: user }))).toMatchObject({
      user_session: null,
      access_key_last4: null,
    });
  });

  test("an attack sequence names its actor, its first resource and its addresses", () => {
    expect(meta(attackSequence())).toMatchObject({
      severity: "critical",
      resource_type: "AttackSequence",
      resource_name: "invoices",
      resource_service: "billing",
      user_name: "Admin",
      user_session: "dana@example.com",
      remote_ips: ["81.2.69.7"],
      access_key_last4: ACCESS_KEY.slice(-4),
    });
  });

  test("a finding that belongs to a sequence keeps the sequence's ARN, and no other text there", () => {
    const arn = findingArn(findingId(9));
    const of = (v: string) =>
      meta(finding({ top: { AssociatedAttackSequenceArn: v } }))["sequence_arn"];
    expect(of(arn)).toBe(arn);
    expect(of(`see ${ACCESS_KEY}`)).toBeNull();
  });

  test("no access key id reaches the item, wherever it stands", () => {
    const row = mapped(
      finding({
        title: `Key ${ACCESS_KEY} and ${SESSION_KEY.slice(0, 9)}\u200b${SESSION_KEY.slice(9)} were used`,
        resource: {
          ResourceType: ACCESS_KEY,
          ...accessKeyResource({ PrincipalId: `AROA:${ACCESS_KEY}`, UserName: `u-${ACCESS_KEY}` }),
          InstanceDetails: {
            InstanceId: `x${ACCESS_KEY}`,
            Tags: [{ Key: "service", Value: ACCESS_KEY }],
          },
        },
      }),
    ).row;
    const text = JSON.stringify([row, mapped(attackSequence()).row]);
    expect(text).not.toContain(ACCESS_KEY);
    expect(text).not.toContain(SESSION_KEY);
    expect(row.title).toBe("Key ****MPLE and ****MPL3 were used");
    expect(row.metadata).toMatchObject({
      resource_name: "x****MPLE",
      resource_service: "****MPLE",
      user_session: "****MPLE",
    });
  });

  test("a key at the end of a long title is not cut into half a key", () => {
    const { title } = mapped(finding({ title: `${"a".repeat(285)} ${ACCESS_KEY}` })).row;
    expect(title).toEndWith("****MPLE");
  });

  test("nor is one at the end of a long tag", () => {
    const Tags = [{ Key: "service", Value: `${"x".repeat(112)}${ACCESS_KEY}` }];
    const resource = { InstanceDetails: { InstanceId: "i-1", Tags } };
    expect(meta(finding({ resource }))["resource_service"]).toBe(`${"x".repeat(112)}****MPLE`);
  });

  test("control characters cannot begin a line of their own, and a title is at most 300", () => {
    const { title } = mapped(finding({ title: `a\u001b[2J\nb${"c".repeat(400)}` })).row;
    expect(title).toStartWith("a [2J b");
    expect(title).toHaveLength(300);
  });

  test("a title without text gives way to the finding's type", () => {
    expect(mapped(finding({ title: " \n" })).row.title).toBe(
      "CryptoCurrency:EC2/BitcoinTool.B!DNS",
    );
  });

  test("an archived one is closed when first noticed, an open one has no closing time", () => {
    const archived = finding({ archived: true });
    expect(mapped(archived)).toMatchObject({
      state: "archived",
      row: { metadata: { state: "archived", closed_at_ms: NOW } },
    });
    expect(mapped(archived, { priorClosedAtMs: 5 }).row.metadata).toMatchObject({
      closed_at_ms: 5,
    });
    expect(mapped(finding(), { priorClosedAtMs: 5 }).row.metadata).toMatchObject({
      closed_at_ms: null,
    });
  });

  test("the time it was last seen, else last changed, else now", () => {
    const at = (o: Parameters<typeof finding>[0]) => mapped(finding(o)).row.modifiedAt;
    expect(at({ lastSeen: null })).toBe(Date.parse("2026-12-30T08:00:00Z"));
    expect(at({ lastSeen: "soon", updatedAt: "later" })).toBe(NOW);
    expect(mapped(finding({ updatedAt: "later" })).updatedMs).toBeNull();
  });

  test("another partition has no address in this console", () => {
    const { row } = mapped(finding({ partition: "aws-cn", region: "cn-north-1" }));
    expect(row).toMatchObject({
      url: null,
      canonicalUrl: null,
      metadata: { region: "cn-north-1" },
    });
  });

  test("a sample is told by GuardDuty's own mark, never by the title", () => {
    expect(mapThreat(finding({ sample: true }), ctx)).toBe("sample");
    expect(mapped(finding({ title: "[SAMPLE] The instance" })).row.title).toBe(
      "[SAMPLE] The instance",
    );
    const broken = { AdditionalInfo: { Value: '{"sample":true' } };
    expect(mapped(finding({ service: broken })).state).toBe("open");
    const quoted = { AdditionalInfo: { Value: '{"threatName":"\\"sample\\":true"}' } };
    expect(mapped(finding({ service: quoted })).state).toBe("open");
  });

  test.each<[string, unknown]>([
    ["no object", "text"],
    ["no id", finding({ top: { Id: undefined } })],
    ["an id that could be an option", finding({ top: { Id: "--debug" } })],
    ["no ARN", finding({ top: { Arn: undefined } })],
    ["the ARN of another finding", finding({ top: { Arn: findingArn(findingId(2)) } })],
    ["an ARN whose Region is none", finding({ region: "x" })],
    ["no severity", finding({ severity: "8" })],
    ["a severity that is no number", finding({ severity: Number.NaN })],
    ["no type", finding({ top: { Type: "" } })],
  ])("cannot be read: %s", (_name, raw) => {
    expect(mapThreat(raw, ctx)).toBeNull();
  });
});

test.each([
  [10, "critical"],
  [9, "critical"],
  [8.9, "high"],
  [7, "high"],
  [6.9, "medium"],
  [4, "medium"],
  [3.9, "low"],
  [1, "low"],
] as const)("severity %p is %s", (score, word) => {
  expect(severityWord(score)).toBe(word);
});
