import { afterEach, describe, expect, test } from "bun:test";

import { readAccessState } from "../../access/read.ts";
import {
  type Account,
  allow,
  answer,
  arn,
  type Harness,
  harness,
  refused,
  type Use,
} from "../../access/testing/access-sync.test-helpers.ts";
import { DAY_MS } from "../../access/unused.ts";
import { runAccessReview } from "../access-review.ts";
import { UNESCAPED_LINK } from "./__fixtures__/security-seed.ts";
import { knowsTarget } from "./access-review-queries.ts";
import { contractViolations } from "./brief-contract.ts";
import { renderAccessReview } from "./render.ts";

let h: Harness | undefined;
afterEach(() => h?.db.close());

function start(account: Account, use: Record<string, Use> = {}): Harness {
  h = harness(account, use);
  return h;
}

function briefOf(x: Harness, target?: string, syncProblem: string | null = null) {
  const brief = runAccessReview({
    state: readAccessState(x.db),
    rules: x.config,
    terraformRepoOf: (account) => (account === "123456789012" ? "acme/infra" : null),
    target,
    syncProblem,
    now: x.now,
  });
  const text = renderAccessReview(brief);
  expect(contractViolations(brief, text)).toEqual([]);
  return { brief, text };
}

const USE: Record<string, Use> = {
  [arn("policy/read")]: { s3: null },
  [arn("policy/write")]: { sqs: Date.parse("2025-06-01T00:00:00Z") },
  [arn("role/admin")]: { iam: Date.parse("2026-02-01T00:00:00Z"), "iam:DeleteUser": null },
};
const MIXED: Account = {
  users: [{ name: "amy", attached: ["read"] }],
  roles: [
    { name: "app", attached: ["read", "write"] },
    { name: "admin", inline: { rights: allow(["iam:DeleteUser", "iam:List*"]) } },
  ],
  groups: [{ name: "devs", attached: ["shared"] }],
  policies: [
    { name: "read", document: allow("s3:GetObject") },
    { name: "write", document: allow("sqs:*", { Condition: { Bool: { a: "true" } } }) },
    { name: "shared", document: allow("sns:*") },
    { name: "alone", document: allow("sns:*") },
  ],
};

describe("what it lists", () => {
  test("the riskiest first, with the last use, the holders and the Terraform repository", async () => {
    const x = start(MIXED, USE);
    await x.syncFor(31);
    const { brief, text } = briefOf(x);
    expect(brief.policies.rows.map((p) => p.name)).toEqual(["rights", "write", "read"]);
    expect(text).toContain("# Unused access · AWS account 123456789012\n");
    expect(text).toContain("3 permissions in 3 policies unused for 30 days or more.");
    expect(text).toContain("1 permission cannot be told.");
    expect(text).toContain("Inline policy, held by role admin.");
    expect(text).toContain("- `iam:DeleteUser` (statement 1): AWS recorded no use of it");
    expect(text).toContain(
      "- `sqs:*` (statement 1, with a condition): last use of anything of sqs: 2025-06-01",
    );
    expect(text).toContain("Managed policy, held by role app, user amy.");
    expect(text).toContain("The Terraform of this account: acme/infra.");
    expect(text).toContain("- 1 policy: a group has it");
    expect(text).toContain("- 1 policy: nobody has it");
    expect(text).toContain("Nobody has: alone.");
    expect(text).toContain("## Before you remove one");
  });

  test("before the time is up: a number and the day, and no finding", async () => {
    const x = start(MIXED, USE);
    await x.syncFor(3);
    const { text } = briefOf(x);
    expect(text).toContain("No permission is known to be unused for 30 days.");
    expect(text).toContain("unused so far; the first can count from 2026-01-31.");
    expect(text).toContain("## Unused permissions\n\nNone known.");
    expect(text).not.toContain("Terraform");
  });
});

describe("one policy or principal", () => {
  test("a policy by name or ARN, a principal by either, in any case", async () => {
    const x = start(MIXED, USE);
    await x.syncFor(31);
    const names = (target: string) => briefOf(x, target).brief.policies.rows.map((p) => p.name);
    expect(names("READ")).toEqual(["read"]);
    expect(names(arn("policy/write"))).toEqual(["write"]);
    expect(names("app")).toEqual(["write", "read"]);
    expect(names(arn("group/devs"))).toEqual(["shared"]);
    const state = readAccessState(x.db);
    if (state === undefined) throw new Error("nothing stored");
    expect(["amy", "alone", arn("role/app")].map((t) => knowsTarget(state, t))).toEqual([
      true,
      true,
      true,
    ]);
    expect(knowsTarget(state, "nobody")).toBe(false);
  });

  test("why it is not judged, when it counts, or that nothing is unused", async () => {
    const x = start(MIXED, USE);
    await x.syncFor(3);
    expect(briefOf(x, "shared").text).toContain("Not judged: a group has it.");
    const early = briefOf(x, "read").text;
    expect(early).toContain("It counts from 2026-01-31, when Nimbus has watched it for 30 days:");
    expect(early).toContain("- `s3:GetObject`");
    await x.syncFor(31);
    x.use[arn("policy/read")] = { s3: x.now, "s3:GetObject": x.now };
    await x.sync();
    expect(briefOf(x, "read").text).toContain("Nothing here is known to be unused.");
  });
});

describe("what is not known is said", () => {
  test("never read, and too old to judge", async () => {
    const x = start(MIXED, USE);
    const never = briefOf(x, undefined, "The read of AWS is paused.").text;
    expect(never).toContain("_The read of AWS is paused._");
    expect(never).toContain("has not been read whole yet");
    expect(never).toContain("Nothing can be said now.");
    await x.syncFor(31);
    x.answers = (args) =>
      args[1] === "get-account-authorization-details" ? refused("AccessDenied") : undefined;
    x.now += 3 * DAY_MS;
    await expect(x.sync()).rejects.toThrow();
    const stale = briefOf(x).text;
    expect(stale).toContain("too old to call anything unused");
    expect(stale).toContain("Nothing can be said now.");
    expect(stale).toContain("- The last read of what IAM grants failed: ");
    expect(stale).not.toContain("sqs:*");
  });

  test("a Region AWS records no use in", async () => {
    const x = start({ ...MIXED, regions: ["ca-west-1"] }, USE);
    await x.syncFor(31);
    const { text } = briefOf(x);
    expect(text).toContain(
      "_AWS records no use in ca-west-1, and this account has it switched on.",
    );
    expect(text).toContain("No permission is known to be unused for 30 days.");
    expect(text).not.toContain("sqs:*");
    x.account = MIXED;
    await x.sync();
    expect(briefOf(x).text).not.toContain("ca-west-1");
  });

  test("a report that failed or never came, and a run that ended early", async () => {
    const x = start(MIXED, USE);
    x.answers = (args) =>
      args[1] === "generate-service-last-accessed-details"
        ? refused("ThrottlingException")
        : undefined;
    await x.sync();
    const { text } = briefOf(x);
    expect(text).toContain("- The last run stopped before every use report was read: ");
    expect(text).toContain("- 3 policies without a use report of the last two days");
    expect(text).toContain("- 1 use reports could not be read at their last try.");
  });
});

test("names from AWS cannot shape the page", async () => {
  const name = "x](https://evil.example)";
  const x = start({ roles: [{ name: "app", inline: { [`a\n## b ${name}`]: allow("s3:`x`") } }] });
  x.answers = (args) =>
    args[1] === "get-service-last-accessed-details"
      ? answer({ JobStatus: "COMPLETED", ServicesLastAccessed: [{ ServiceNamespace: "s3" }] })
      : undefined;
  await x.syncFor(31);
  const { brief, text } = briefOf(x);
  expect(brief.totals.findings).toBe(1);
  expect(text).not.toMatch(UNESCAPED_LINK);
  expect(text).not.toContain("\n## b");
  expect(JSON.stringify(brief)).not.toContain("`");
});

describe("a long list of unused permissions", () => {
  test("the ones that give access or write come first, so the cut drops only reads", async () => {
    const reads = Array.from({ length: 41 }, (_, i) => `athena:Get${String(i).padStart(2, "0")}`);
    const x = start(
      {
        roles: [{ name: "r", attached: ["big"] }],
        policies: [{ name: "big", document: allow([...reads, "zed:PutThing", "sts:AssumeRole"]) }],
      },
      { [arn("policy/big")]: { athena: null, zed: null, sts: null } },
    );
    await x.syncFor(31);
    const findings = briefOf(x).brief.policies.rows[0]?.findings;
    expect(findings?.total).toBe(43);
    expect(findings?.rows.map((r) => r.entry).slice(0, 3)).toEqual([
      "sts:AssumeRole",
      "zed:PutThing",
      "athena:Get00",
    ]);
    expect(findings?.rows).toHaveLength(40);
  });
});
