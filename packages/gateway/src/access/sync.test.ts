import { afterEach, describe, expect, test } from "bun:test";
import { createStubVault, syncTestContext } from "../connectors/connector-sync-test-helpers.ts";
import { readAccessState } from "./read.ts";
import { accessStore, eraseAccessReviewForService } from "./store.ts";
import { accessReviewRefusal, isAccessReviewRefusal, OFF_REASON } from "./sync.ts";
import {
  ACCOUNT,
  type Account,
  allow,
  answer,
  arn,
  type Harness,
  harness,
  inventoryBody,
  refused,
  reportBody,
} from "./testing/access-sync.test-helpers.ts";
import { DAY_MS } from "./unused.ts";

let h: Harness | undefined;
afterEach(() => h?.db.close());

const ONE: Account = {
  roles: [{ name: "app", attached: ["p"] }],
  policies: [{ name: "p", document: allow("s3:*") }],
};
const POLICY = arn("policy/p");
const REPORT = "generate-service-last-accessed-details";
const start = (account: Account = ONE): Harness => {
  h = harness(account, { [POLICY]: { s3: null } });
  return h;
};
const state = (x: Harness) => {
  const s = readAccessState(x.db);
  if (s === undefined) throw new Error("nothing stored");
  return s;
};
const asked = (x: Harness) =>
  x.calls.flatMap((c) => c.filter((a) => a.startsWith("--arn=")).map((a) => a.slice(6)));

test("five read commands and no other, with every value inside its own argument", async () => {
  const x = start();
  await x.sync();
  const NO_PAGES = "--no-paginate";
  expect(x.calls).toEqual([
    ["sts", "get-caller-identity"],
    ["account", "list-regions"],
    [
      "iam",
      "get-account-authorization-details",
      NO_PAGES,
      "--filter",
      "User",
      "Role",
      "Group",
      "LocalManagedPolicy",
    ],
    ["iam", REPORT, `--arn=${POLICY}`, "--granularity=ACTION_LEVEL"],
    ["iam", "get-service-last-accessed-details", "--job-id=job-0000-1"],
  ]);
});

test("every command of a run gets the credential read at its start", async () => {
  const x = start();
  await x.sync();
  expect(x.credentials).toMatchObject([{ AWS_ACCESS_KEY_ID: "AKIAEXAMPLE" }]);
  expect(x.calls.length).toBeGreaterThan(1);
});

test("without a stored credential nothing is run and nothing is stored", async () => {
  const x = start();
  await x.syncable.sync(syncTestContext(x.db, createStubVault({}), "aws_access"), null);
  expect(x.calls).toEqual([]);
  expect(readAccessState(x.db)).toBeUndefined();
});

describe("the inventory", () => {
  const paged = (x: Harness, second: () => ReturnType<typeof answer>) => {
    x.answers = (args) => {
      if (args[1] !== "get-account-authorization-details") return undefined;
      if (args.includes("--marker=next/1+=")) return second();
      const { policies: _later, ...first } = x.account;
      return answer({ ...inventoryBody(first), IsTruncated: true, Marker: "next/1+=" });
    };
  };

  test("is read to the last page, and a role in two parts is put together", async () => {
    const x = start();
    paged(x, () =>
      answer(inventoryBody({ ...ONE, roles: [{ name: "app", inline: { own: allow("sqs:*") } }] })),
    );
    await x.sync();
    const role = arn("role/app");
    expect(state(x).policies.map((p) => [p.key, p.holders])).toEqual([
      [POLICY, [role]],
      [`${role}#own`, [role]],
    ]);
  });

  test.each([
    ["denied", () => refused("AccessDenied"), "may not call iam:GetAccountAuthorizationDetails"],
    ["throttled", () => refused("Throttling"), "limiting"],
    ["cut off", () => ({ ok: true, text: '{"UserDetailList": [' }), "could not be read"],
    ["a marker that is a file", () => answer({ IsTruncated: true, Marker: "file:///x" }), "read"],
    ["no marker for the next page", () => answer({ IsTruncated: true }), "could not be read"],
    ["a role without a name", () => answer({ RoleDetailList: [{ Arn: "x" }] }), "read"],
    ["a list that is none", () => answer({ Policies: {} }), "could not be read"],
  ])("page two %s: the old rows stay, and the sync fails with its reason", async (_n, two, why) => {
    const x = start();
    await x.sync();
    const before = state(x);
    x.now += 1000;
    paged(x, two);
    await expect(x.sync()).rejects.toThrow(why);
    const after = state(x);
    expect(after.policies).toEqual(before.policies);
    expect(after.run).toMatchObject({ inventoryAt: before.run.inventoryAt });
    expect(after.run.inventoryGap).toContain(why);
    expect(JSON.stringify(after.run)).not.toContain("secret-name");
    x.answers = () => undefined;
    await x.sync();
    expect(state(x).run.inventoryGap).toBeNull();
  });

  test("more than fifty pages is an error, not a shorter list", async () => {
    const x = start();
    x.answers = (args) =>
      args[1] === "get-account-authorization-details"
        ? answer({ IsTruncated: true, Marker: "more" })
        : undefined;
    await expect(x.sync()).rejects.toThrow("holds more than this release reads");
    expect(x.calls).toHaveLength(52);
  });

  test("a document the API itself encoded is read too", async () => {
    const x = start({
      roles: [{ name: "app", inline: { a: encodeURIComponent(JSON.stringify(allow("s3:*"))) } }],
    });
    await x.sync();
    expect(state(x).policies[0]?.entries).toMatchObject([{ entry: "s3:*" }]);
  });

  test("what is gone in AWS is gone here, its reports too", async () => {
    const x = start();
    await x.sync();
    expect(state(x).uses.size).toBe(1);
    x.account = { roles: [{ name: "app" }] };
    await x.sync();
    expect(state(x)).toMatchObject({ policies: [], subjects: new Map(), uses: new Map() });
  });
});

test("a refused credential fails the sync before anything is stored", async () => {
  const x = start();
  x.answers = () => refused("InvalidClientTokenId");
  await expect(x.sync()).rejects.toThrow("refused the stored credential");
  expect(readAccessState(x.db)).toBeUndefined();
});

test("a policy keeps the mark that the owner was told of it; one made again does not", async () => {
  const x = start();
  await x.sync();
  accessStore(x.db, new AbortController().signal).noticed(ACCOUNT, [POLICY], x.now);
  const marked = x.now;
  const noticedAt = () => state(x).policies[0]?.noticedAt;
  x.now += DAY_MS;
  await x.sync();
  expect(noticedAt()).toBe(marked);
  x.account = { ...ONE, policies: [{ name: "p", id: "new", document: allow("s3:*") }] };
  await x.sync();
  expect(noticedAt()).toBeNull();
  expect(state(x).run.noticeAt).toBe(marked);
});

describe("the Region list", () => {
  const region = (RegionName: unknown, RegionOptStatus: unknown = "ENABLED") => ({
    RegionName,
    RegionOptStatus,
  });
  test.each([
    ["denied", refused("AccessDeniedException"), "may not call account:ListRegions"],
    ["empty", answer({ Regions: [] }), "account:ListRegions could not be read"],
    ["missing", answer({}), "account:ListRegions could not be read"],
    ["cut", answer({ Regions: [region("us-east-1")], NextToken: "x" }), "could not be read"],
    ["odd", answer({ Regions: [region("somewhere")] }), "could not be read"],
    ["without a status", answer({ Regions: [region("us-east-1", 1)] }), "could not be read"],
  ])("%s: the inventory is not stored, and the sync says why", async (_n, given, why) => {
    const x = start();
    x.answers = (args) => (args[1] === "list-regions" ? given : undefined);
    await expect(x.sync()).rejects.toThrow(why);
    expect(state(x)).toMatchObject({ policies: [], run: { inventoryAt: null } });
    expect(state(x).run.inventoryGap).toContain(why);
  });

  test("one that is being switched on or off counts as on", async () => {
    const x = start();
    const Regions = ["ENABLING", "DISABLING", "DISABLED"].map((s, i) =>
      region(`xx-new-${String(i + 1)}`, s),
    );
    x.answers = (args) => (args[1] === "list-regions" ? answer({ Regions }) : undefined);
    await x.sync();
    expect(state(x).run.untrackedRegions).toEqual(["xx-new-1", "xx-new-2"]);
  });
});

describe("the use reports", () => {
  const roles = (n: number, name = (i: number) => `r${String(i).padStart(3, "0")}`): Account => ({
    roles: Array.from({ length: n }, (_, i) => ({
      name: name(i),
      inline: { own: allow("s3:*") },
    })),
  });

  test("at most a hundred a run, the one tried longest ago first", async () => {
    const x = start(roles(150));
    await x.sync();
    expect(asked(x)).toHaveLength(100);
    x.now += 1000;
    await x.sync();
    expect(new Set(asked(x)).size).toBe(150);
    expect(asked(x).slice(100, 102)).toEqual([arn("role/r100"), arn("role/r101")]);
  });

  test("ten minutes a run", async () => {
    const x = start(roles(20));
    x.onCall = (args) => {
      if (args[1] === REPORT) x.now += 60_000;
    };
    await x.sync();
    expect(asked(x)).toHaveLength(10);
  });

  test("one that always fails keeps its old rows and does not hold up the others", async () => {
    const x = start(roles(3));
    const bad = arn("role/r000");
    x.use = { [bad]: { s3: 5 } };
    await x.sync();
    const first = state(x).subjects.get(bad)?.reportAt;
    x.now += 1000;
    x.answers = (args) => (args.includes(`--arn=${bad}`) ? refused("NoSuchEntity") : undefined);
    await x.sync();
    const { subjects, uses } = state(x);
    expect(subjects.get(bad)).toMatchObject({ reportAt: first, gap: expect.any(String) });
    expect(uses.get(bad)).toEqual([{ service: "s3", action: "", lastUsedAt: 5 }]);
    expect(subjects.get(arn("role/r002"))?.reportAt).toBeGreaterThan(first ?? 0);
  });

  const details = (x: Harness, body: () => ReturnType<typeof answer>) => {
    x.answers = (args) => (args[1] === "get-service-last-accessed-details" ? body() : undefined);
  };
  test("one that is not ready is waited for", async () => {
    const x = start();
    let left = 3;
    details(x, () => answer(left-- > 0 ? { JobStatus: "IN_PROGRESS" } : reportBody({ s3: 7 })));
    await x.sync();
    expect(state(x).uses.get(POLICY)).toEqual([{ service: "s3", action: "", lastUsedAt: 7 }]);
  });

  test.each([
    ["never ready", { JobStatus: "IN_PROGRESS" }, "too long"],
    ["failed", { JobStatus: "FAILED" }, "could not make"],
    ["without a status", {}, "could not make"],
    [
      "a date that is none",
      {
        ...reportBody({}),
        ServicesLastAccessed: [{ ServiceNamespace: "s3", LastAuthenticated: "soon" }],
      },
      "could not be read",
    ],
    [
      "a service without a name",
      { ...reportBody({}), ServicesLastAccessed: [{}] },
      "could not be read",
    ],
    [
      "services that are no list",
      { ...reportBody({}), ServicesLastAccessed: 1 },
      "could not be read",
    ],
    ["pages without end", { ...reportBody({}), IsTruncated: true, Marker: "m" }, "longer than"],
  ])("%s: nothing is stored, and why is", async (_name, body, why) => {
    const x = start();
    details(x, () => answer(body));
    await x.sync();
    expect(state(x).subjects.get(POLICY)).toMatchObject({
      reportAt: null,
      gap: expect.stringContaining(why),
    });
    expect(state(x).uses.size).toBe(0);
  });

  test("a service on two pages is stored once, with its latest use", async () => {
    const x = start();
    let page = 0;
    details(x, () => {
      page += 1;
      const use = [{ s3: 9 }, { s3: null }, { s3: 7 }][page - 1] ?? {};
      return answer({ ...reportBody(use), IsTruncated: page < 3, Marker: "m" });
    });
    await x.sync();
    expect(state(x).uses.get(POLICY)).toEqual([{ service: "s3", action: "", lastUsedAt: 9 }]);
  });

  test("a failure on page two keeps the rows of the last whole report", async () => {
    const x = start();
    await x.sync();
    x.now += 1000;
    let page = 0;
    details(x, () => {
      page += 1;
      return page === 1
        ? answer({ ...reportBody({ s3: 9 }), IsTruncated: true, Marker: "m" })
        : refused("ServiceFailure");
    });
    await x.sync();
    expect(state(x).uses.get(POLICY)).toEqual([{ service: "s3", action: "", lastUsedAt: null }]);
  });

  test("a missing permission ends the run and fails the sync; a limit only ends the run", async () => {
    const x = start(roles(3));
    const failing = (code: string) => {
      x.calls.length = 0;
      x.answers = (args) => (args[1] === REPORT ? refused(code) : undefined);
    };
    failing("AccessDeniedException");
    await expect(x.sync()).rejects.toThrow("iam:GenerateServiceLastAccessedDetails");
    expect(asked(x)).toHaveLength(1);
    failing("ThrottlingException");
    await x.sync();
    expect(asked(x)).toHaveLength(1);
    expect(state(x).run.reportsGap).toContain("limiting");
    x.answers = () => undefined;
    await x.sync();
    expect(state(x).run.reportsGap).toBeNull();
  });

  test("a name AWS allows but this release does not ask about never reaches a command", async () => {
    const x = start(roles(1, () => "x --profile=other;$(id)"));
    await x.sync();
    expect(asked(x)).toEqual([]);
    expect([...state(x).subjects.values()][0]?.gap).toContain("characters");
  });
});

test("another account starts its own rows; the old ones go after a week", async () => {
  const x = start();
  await x.sync();
  const accounts = () =>
    (x.db.query("SELECT account FROM access_policy").all() as { account: string }[]).map(
      (r) => r.account,
    );
  const other = "210987654321";
  x.account = { ...ONE, id: other };
  x.now += DAY_MS;
  await x.sync();
  expect(state(x).run.account).toBe(other);
  expect(accounts().sort()).toEqual([ACCOUNT, other]);
  x.now += 7 * DAY_MS;
  await x.sync();
  expect(accounts()).toEqual([other]);
});

describe("ending it", () => {
  test("a stop in mid-run stores nothing more, and the run does not fail", async () => {
    const x = start();
    let stopped: Promise<void> | undefined;
    x.onCall = (args) => {
      if (args[1] === REPORT) stopped = x.syncable.stop();
    };
    x.answers = (args) => (args[1] === REPORT ? { ok: false, text: "" } : undefined);
    await x.sync();
    await stopped;
    expect(state(x).subjects.get(POLICY)).toMatchObject({ reportAt: null, gap: null });
    const calls = x.calls.length;
    await x.sync();
    expect(x.calls).toHaveLength(calls);
  });

  test("a removal during the inventory leaves nothing behind", async () => {
    const x = start();
    let removed: Promise<void> | undefined;
    x.onCall = (args) => {
      if (args[1] !== "get-account-authorization-details") return;
      removed = x.syncable.abortForRemoval?.().then(() => {
        eraseAccessReviewForService(x.db, "aws");
      });
    };
    await x.sync();
    await removed;
    expect(readAccessState(x.db)).toBeUndefined();
  });

  test("rows erased during the inventory do not come back, and the next run reads again", async () => {
    const x = start();
    x.onCall = (args) => {
      if (args[1] === "get-account-authorization-details") eraseAccessReviewForService(x.db, "aws");
    };
    await x.sync();
    expect(readAccessState(x.db)).toBeUndefined();
    x.onCall = () => {};
    await x.sync();
    expect(state(x).policies).toHaveLength(1);
  });

  test("rows erased while the account is asked for are not written by that run", async () => {
    const x = start();
    x.onCall = (args) => {
      if (args[1] === "get-caller-identity") eraseAccessReviewForService(x.db, "aws");
    };
    await x.sync();
    expect(readAccessState(x.db)).toBeUndefined();
  });

  test("only the removal of AWS or of the review erases it", async () => {
    const x = start();
    await x.sync();
    eraseAccessReviewForService(x.db, "github");
    expect(state(x).policies).toHaveLength(1);
    eraseAccessReviewForService(x.db, "aws_access");
    expect(readAccessState(x.db)).toBeUndefined();
  });
});

test("the section off or refused: nothing runs, and the reason is ours", async () => {
  const x = start();
  x.config = { ...x.config, aws: false };
  expect(x.syncable.preflight?.()).toBe(OFF_REASON);
  await expect(x.sync()).rejects.toThrow(OFF_REASON);
  expect(x.calls).toEqual([]);
  const refusal = accessReviewRefusal({ kind: "error", message: "bad" });
  expect(refusal).toContain("bad");
  expect([refusal, OFF_REASON, "paused by the owner", null].map(isAccessReviewRefusal)).toEqual([
    true,
    true,
    false,
    false,
  ]);
});
