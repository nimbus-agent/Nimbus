/**
 * I72 (Phase 12 Wave 4): Nimbus changes nothing in AWS, and an entry is called unused only from a
 * whole, fresh inventory and report, after Nimbus itself watched the grant for the whole time, and
 * never in a policy the rules leave out. The table of rules is `access/unused.test.ts`; the static
 * half is D58.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { checkAccessReview } from "../../../../scripts/structure-audit/invariants/access-review.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { readAccessState } from "../access/read.ts";
import {
  type Account,
  allow,
  answer,
  arn,
  type Harness,
  harness,
  inventoryBody,
} from "../access/testing/access-sync.test-helpers.ts";
import { DAY_MS } from "../access/unused.ts";
import { LOCAL_ONLY_SYNTHESIS_METHODS } from "../agents/_lib/agent-synthesis-runner.ts";
import { plantForTest, unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import { EXTERNAL_AGENT_NAMES } from "../ipc/agents-rpc.ts";
import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";

let h: Harness | undefined;
afterEach(() => {
  unplantForTest();
  h?.db.close();
});

const POLICY = arn("policy/p");
const ONE: Account = {
  roles: [{ name: "app", attached: ["p"] }],
  policies: [{ name: "p", document: allow("s3:*") }],
};
const start = (account: Account = ONE): Harness => {
  h = harness(account, { [POLICY]: { s3: null } });
  return h;
};
const findings = (x: Harness): number =>
  x.review().policies.reduce((n, p) => n + p.findings.length, 0);

describe("I72: nothing in AWS is changed", () => {
  test("every command of a whole month is one of the five reads", async () => {
    const x = start();
    await x.syncFor(31);
    expect(new Set(x.calls.map((c) => `${c[0]} ${c[1]}`))).toEqual(
      new Set([
        "sts get-caller-identity",
        "account list-regions",
        "iam get-account-authorization-details",
        "iam generate-service-last-accessed-details",
        "iam get-service-last-accessed-details",
      ]),
    );
  });

  test("the static half: other commands and other writers are caught, the real files pass", async () => {
    const paths = [
      "access/aws-iam.ts",
      "access/unused.ts",
      "access/read.ts",
      "access/store.ts",
      "access/watch.ts",
      "agents/access-review.ts",
      "agents/_lib/access-review-queries.ts",
      "agents/_lib/render/access-review.ts",
    ];
    const erasers = ["commands/data-delete.ts", "index/item-store.ts"];
    const files = await Promise.all(
      [...paths, ...erasers].map(async (p) => {
        const relPath = `packages/gateway/src/${p}`;
        return { relPath, contents: await read(relPath) };
      }),
    );
    expect(checkAccessReview(files)).toEqual([]);
    const [aws, ...others] = files;
    if (aws === undefined) throw new Error("no file");
    const worse = { ...aws, contents: `${aws.contents}\nrun(["iam", "delete-role-policy"]);` };
    expect(checkAccessReview([worse, ...others]).map((v) => v.rule)).toEqual([
      "access-aws-command",
    ]);
    const asks = files.map((f) =>
      f.relPath.endsWith("access-review-queries.ts")
        ? { ...f, contents: `${f.contents}\nfetch("https://x.example");` }
        : f,
    );
    expect(checkAccessReview(asks).map((v) => v.rule)).toEqual(["access-rules-pure"]);
  });
});

describe("I72: unused is only said when it is known", () => {
  test("not before Nimbus watched the grant for the whole time", async () => {
    const x = start();
    await x.syncFor(29);
    expect(findings(x)).toBe(0);
    await x.syncFor(2);
    expect(findings(x)).toBe(1);
  });

  test("not from an inventory that was cut, once the last whole one is two days old", async () => {
    const x = start();
    await x.syncFor(31);
    x.answers = (args) =>
      args[1] === "get-account-authorization-details"
        ? answer({ ...inventoryBody({}), IsTruncated: true })
        : undefined;
    x.now += 2 * DAY_MS + 1;
    await expect(x.sync()).rejects.toThrow();
    expect(findings(x)).toBe(0);
  });

  test("not when a break-glass role holds the policy too", async () => {
    const x = start({ ...ONE, roles: [...(ONE.roles ?? []), { name: "glass", attached: ["p"] }] });
    x.config = { ...x.config, ignore: [arn("role/glass")] };
    await x.syncFor(31);
    expect(findings(x)).toBe(0);
  });
});

describe("I72: the brief is the owner's alone", () => {
  test("no external surface, no LAN, no remote model, and its kind check comes first", async () => {
    expect(EXTERNAL_AGENT_NAMES).not.toContain("accessReview");
    expect(LOCAL_ONLY_SYNTHESIS_METHODS.has("agents.accessReview")).toBe(true);
    expect(() =>
      checkLanMethodAllowed("agents.accessReview", { peerId: "p", writeAllowed: true }),
    ).toThrow(/not callable over LAN/);
    const handler = await read("packages/gateway/src/ipc/agents-rpc/handlers-access-review.ts");
    const body = handler.slice(handler.indexOf("export async function handleAccessReview"));
    const kindCheck = body.indexOf("isOwnerWriteKind(");
    expect(kindCheck).toBeGreaterThan(-1);
    expect(body.indexOf("requireAccessReviewParams(")).toBeGreaterThan(kindCheck);
    expect(body).not.toContain("runner");
  });
});

describe("I72 with I69: a planted decoy is reported and never stored", () => {
  test.each([
    [
      "a policy's name",
      (d: string) => ({ ...ONE, policies: [{ name: d, document: allow("s3:*") }] }),
    ],
    [
      "an entry",
      (d: string) => ({ ...ONE, policies: [{ name: "p", document: allow(`s3:${d}`) }] }),
    ],
    [
      "a resource",
      (d: string) => ({
        ...ONE,
        policies: [{ name: "p", document: allow("s3:*", { Resource: `arn:aws:s3:::${d}` }) }],
      }),
    ],
    [
      "a condition of an inline policy",
      (d: string) => ({
        roles: [
          {
            name: "app",
            inline: { a: allow("s3:*", { Condition: { StringEquals: { "aws:x": d } } }) },
          },
        ],
      }),
    ],
    ["a role's name", (d: string) => ({ roles: [{ name: d, inline: { a: allow("s3:*") } }] })],
  ] satisfies [string, (d: string) => Account][])("%s", async (_name, account) => {
    const decoy = plantForTest();
    const x = start(account(decoy.github));
    await x.sync();
    const dump = JSON.stringify(readAccessState(x.db)?.policies);
    expect(dump).toBe("[]");
    expect(readAccessState(x.db)?.run.heldBack).toBe(1);
    expect(decoy.sightings()).toMatchObject([{ place: "index", detail: "aws_access" }]);
  });

  test("one inside an inline policy is told even when its role is left out for another", async () => {
    const decoy = plantForTest();
    const x = start({
      roles: [
        {
          name: decoy.github,
          inline: { a: allow("s3:*", { Condition: { StringEquals: { k: decoy.awsSecret } } }) },
        },
      ],
    });
    await x.sync();
    expect(readAccessState(x.db)?.run.heldBack).toBe(1);
    expect(new Set(decoy.sightings().map((s) => s.honeytokenId))).toEqual(new Set(["gh", "aw"]));
  });

  test("a policy whose other holder is left out can never be found unused", async () => {
    const decoy = plantForTest();
    const x = start({
      ...ONE,
      roles: [...(ONE.roles ?? []), { name: decoy.github, attached: ["p"] }],
    });
    await x.syncFor(31);
    expect(x.policy(POLICY)).toMatchObject({ state: "holders_unclear", findings: [] });
  });
});
