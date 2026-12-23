/** What the Okta access review reads and keeps (I73), against a fake Okta over a real index. */
import { afterEach, describe, expect, test } from "bun:test";
import { oktaPageAddress } from "../connectors/okta-read.ts";
import { plantForTest, unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import { appsOf, assignmentOf } from "./answers.ts";
import { OKTA_USE_MAX_PAGES } from "./log.ts";
import { eraseOktaAccessForService, oktaAccessStore } from "./store.ts";
import {
  createOktaAccessSyncable,
  isOktaAccessRefusal,
  OKTA_APPS_FOR_MS,
  OKTA_APPS_PER_RUN,
  OKTA_OFF_REASON,
} from "./sync.ts";
import {
  type FakeApp,
  type OktaHarness,
  ORG,
  oktaHarness,
  START,
  saml,
  signIn,
} from "./testing/okta-org.test-helpers.ts";
import { DAY_MS } from "./types.ts";

let h: OktaHarness | undefined;
afterEach(() => {
  unplantForTest();
  h?.db.close();
  h = undefined;
});
const start = (...args: Parameters<typeof oktaHarness>): OktaHarness => {
  h = oktaHarness(...args);
  return h;
};
const DANA = { id: "00u1", name: "dana" };
const ELI = { id: "00u2", name: "eli" };
const FAY = { id: "00u3", name: "fay" };
const CRM = saml("0oa1", [DANA, ELI, FAY], "CRM");

async function failure(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("it did not fail");
}
const named = (x: OktaHarness, appId = CRM.id) => x.state()?.apps.find((a) => a.appId === appId);
const paths = (x: OktaHarness): string[] => x.asked.map((a) => a.url.pathname);
const status = (code: number, headers: Record<string, string> = {}) =>
  new Response("dana did something", { status: code, headers });

describe("a run", () => {
  test("reads the lists to their last page, then the log, and sends the token to nobody else", async () => {
    const x = start([CRM, { ...saml("0oa2", []), signOnMode: "OPENID_CONNECT" }]);
    expect(await x.sync()).toBe(false);
    expect(paths(x)).toEqual([
      "/api/v1/apps",
      "/api/v1/apps/0oa1/users",
      "/api/v1/apps/0oa1/users",
      "/api/v1/logs",
    ]);
    expect(named(x)?.assignments.map((a) => a.userName)).toEqual(["dana", "eli", "fay"]);
    expect(x.state()?.run).toMatchObject({ otherApps: 1, coveredFrom: START, logReadTo: START });
    for (const { url, init } of x.asked) {
      expect(url.origin).toBe(ORG);
      expect(init).toMatchObject({ redirect: "manual", headers: { Authorization: "SSWS tok-1" } });
      expect(init.method).toBeUndefined();
    }
    expect(x.asked.at(-1)?.url.searchParams.get("filter")).toBe(
      'eventType eq "user.authentication.sso"',
    );
  });

  test("keeps the day of the last sign-in, for listed assignments alone", async () => {
    const x = start([CRM]);
    await x.sync();
    x.log.push(signIn(CRM.id, ELI.id, START + 1), signIn("0oa9", DANA.id, START + 2));
    x.log.push(signIn(CRM.id, "00u9", START + 3), signIn(CRM.id, ELI.id, START));
    x.now = START + 5 * 3_600_000;
    await x.sync();
    const day = Math.floor(START / DAY_MS);
    expect(named(x)?.assignments.map((a) => a.lastUsedOn)).toEqual([null, day, null]);
    expect(x.state()?.run.ssoSeenOn).toBe(day);
    const all = ["okta_access_run", "okta_access_app", "okta_access_assignment"].map((t) =>
      JSON.stringify(x.db.query(`SELECT * FROM ${t}`).all()),
    );
    expect(all.join()).not.toMatch(/00u9|0oa9|secret-login|203\.0\.113/);
  });

  test("an older sign-in never takes the place of a newer one", async () => {
    const x = start([CRM]);
    await x.sync();
    x.now += 3 * DAY_MS;
    x.log.push(signIn(CRM.id, DANA.id, x.now), signIn(CRM.id, DANA.id, START + 1));
    await x.sync();
    expect(named(x)?.assignments[0]?.lastUsedOn).toBe(Math.floor(x.now / DAY_MS));
  });

  test("an assignment keeps its first date; one that went and came back starts again", async () => {
    const x = start([CRM]);
    await x.sync();
    x.now += DAY_MS;
    x.apps = [saml("0oa1", [DANA, FAY], "CRM")];
    await x.sync();
    x.now += DAY_MS;
    x.apps = [CRM];
    await x.sync();
    expect(named(x)?.assignments.map((a) => a.firstSeenAt)).toEqual([
      START,
      START + 2 * DAY_MS,
      START,
    ]);
  });

  test("an application that is gone goes with its assignments", async () => {
    const x = start([CRM, saml("0oa2", [DANA])]);
    await x.sync();
    x.now += DAY_MS;
    x.apps = [CRM];
    await x.sync();
    expect(x.state()?.apps.map((a) => a.appId)).toEqual(["0oa1"]);
    expect(x.db.query("SELECT * FROM okta_access_assignment WHERE app_id = '0oa2'").all()).toEqual(
      [],
    );
  });

  test("without a credential nothing is asked, and an address that is no Okta org is refused", async () => {
    const x = start([CRM]);
    x.origin = "";
    expect(await x.sync()).toBe(false);
    x.origin = "http://acme.okta.com";
    expect((await failure(x.sync())).message).toContain("not the bare https address");
    expect(x.asked).toEqual([]);
  });

  test("another organisation starts from nothing", async () => {
    const x = start([CRM]);
    await x.sync();
    x.origin = "https://other.okta.com";
    x.apps = [];
    await x.sync();
    expect(x.state()).toMatchObject({ run: { origin: "https://other.okta.com" }, apps: [] });
  });
});

describe("a list that cannot be read whole", () => {
  test("a failure on page two of an application's people keeps what was there, with a gap", async () => {
    const x = start([CRM]);
    await x.sync();
    x.now += DAY_MS;
    x.apps = [saml("0oa1", [DANA], "CRM")];
    x.fault = (url) => (url.pathname.endsWith("/users") ? status(500) : undefined);
    await x.sync();
    expect(named(x)).toMatchObject({
      assignedAt: START,
      gap: "okta: the assignments of an application could not be read (HTTP 500)",
    });
    expect(named(x)?.assignments).toHaveLength(3);
    x.now += DAY_MS;
    x.fault = () => undefined;
    await x.sync();
    expect(named(x)).toMatchObject({ gap: null, assignedAt: x.now });
  });

  test("a failure of the application list ends the run and replaces nothing", async () => {
    const x = start([CRM, saml("0oa2", []), saml("0oa3", [])]);
    await x.sync();
    x.now += DAY_MS;
    x.asked.length = 0;
    x.fault = (url) => (url.searchParams.has("after") ? status(503) : undefined);
    expect((await failure(x.sync())).message).toBe(
      "okta: the list of applications could not be read (HTTP 503)",
    );
    expect(x.state()?.apps).toHaveLength(3);
    expect(x.state()?.run).toMatchObject({ appsAt: START });
    expect(x.state()?.run.appsGap).toContain("HTTP 503");
    expect(paths(x)).toEqual(["/api/v1/apps", "/api/v1/apps"]);
  });

  test.each([
    ["another host", "https://evil.example/api/v1/apps?after=2"],
    ["another path", `${ORG}/api/v1/users?after=2`],
    ["no address", "nowhere"],
  ])("a next page at %s is an error, never the end", async (_name, next) => {
    const x = start([CRM]);
    x.fault = (url) =>
      url.pathname === "/api/v1/apps"
        ? Response.json([], { headers: { link: `<${next}>; rel="next"` } })
        : undefined;
    expect((await failure(x.sync())).message).toContain("names no next page of its own");
    expect(x.asked).toHaveLength(1);
  });

  test.each([
    ["no list", Response.json({}), "answer could not be read"],
    ["no JSON", new Response("<html>"), "answer could not be read"],
    ["an id for a path of its own", Response.json([{ id: "../users" }]), "cannot be read"],
    ["an application without an id", Response.json([null]), "cannot be read"],
  ])("%s", async (_name, answer, message) => {
    const x = start([CRM]);
    x.fault = () => answer;
    expect((await failure(x.sync())).message).toContain(message);
    expect(x.state()?.apps).toEqual([]);
  });

  test("a limit ends the run; a refusal ends the lists, the log is still read, and the run fails", async () => {
    const x = start([CRM, saml("0oa2", [])]);
    const users = (answer: () => Response) => (url: URL) =>
      url.pathname.endsWith("/users") ? answer() : undefined;
    const soon = String(Math.floor(Date.now() / 1000) + 60);
    x.fault = users(() => status(429, { "x-rate-limit-reset": soon }));
    expect(await failure(x.sync())).toBeInstanceOf(RateLimitError);
    expect(paths(x)).not.toContain("/api/v1/logs");
    x.now += DAY_MS;
    x.asked.length = 0;
    x.fault = users(() => status(403));
    const refused = await failure(x.sync());
    expect(refused).toBeInstanceOf(UnauthenticatedError);
    expect(refused.message).not.toContain("dana");
    expect(paths(x).filter((p) => p.endsWith("/users"))).toHaveLength(1);
    expect(x.state()?.run.logReadTo).toBe(x.now);
  });

  test("a run asks for so many applications, and a run that goes on asks for the rest", async () => {
    const many: FakeApp[] = Array.from({ length: OKTA_APPS_PER_RUN + 1 }, (_, i) =>
      saml(`a${String(i).padStart(3, "0")}`, []),
    );
    const x = start(many);
    expect(await x.sync()).toBe(true);
    x.asked.length = 0;
    expect(await x.sync()).toBe(false);
    expect(paths(x)).toEqual(["/api/v1/apps/a200/users", "/api/v1/logs"]);
  });

  test("and for so long", async () => {
    const x = start([saml("0oa1", []), saml("0oa2", []), saml("0oa3", [])]);
    x.fault = (url) => {
      if (url.pathname.endsWith("/users")) x.now += OKTA_APPS_FOR_MS / 2;
      return undefined;
    };
    expect(await x.sync()).toBe(true);
    expect(await x.sync()).toBe(false);
    expect(x.state()?.apps.every((a) => a.assignedAt !== null)).toBe(true);
  });
});

describe("the log", () => {
  test("one that is longer than a run goes on at the next, without the lists", async () => {
    const x = start([CRM]);
    await x.sync();
    x.now += DAY_MS;
    for (let i = 0; i < OKTA_USE_MAX_PAGES * 2 + 1; i += 1) {
      x.log.push(signIn(CRM.id, i === OKTA_USE_MAX_PAGES * 2 ? ELI.id : DANA.id, START + i));
    }
    expect(await x.sync()).toBe(true);
    expect(x.state()?.run.logReadTo).toBe(START);
    x.asked.length = 0;
    expect(await x.sync()).toBe(false);
    expect(new Set(paths(x))).toEqual(new Set(["/api/v1/logs"]));
    expect(named(x)?.assignments[1]?.lastUsedOn).not.toBeNull();
    expect(x.state()?.run).toMatchObject({ logReadTo: x.now, coveredFrom: START });
  });

  const refuseStored = (x: OktaHarness, code = 410) => {
    let once = true;
    x.fault = (url) => {
      if (url.pathname !== "/api/v1/logs" || !once) return undefined;
      once = false;
      return status(code);
    };
  };

  test.each([400, 404, 410])(
    "a stored place Okta answers %d is read again by time",
    async (code) => {
      const x = start([CRM]);
      await x.sync();
      x.now += 88 * DAY_MS;
      x.log.push(signIn(CRM.id, DANA.id, START + DAY_MS));
      refuseStored(x, code);
      await x.sync();
      const again = x.asked.at(-2)?.url.searchParams;
      expect(again?.get("since")).toBe(new Date(START - 3_600_000).toISOString());
      expect(x.state()?.run.coveredFrom).toBe(START);
      expect(named(x)?.assignments[0]?.lastUsedOn).not.toBeNull();
    },
  );

  test("beyond what Okta keeps, the watch starts over", async () => {
    const x = start([CRM]);
    await x.sync();
    x.log.push(signIn(CRM.id, DANA.id, START + 1));
    x.now += DAY_MS / 2;
    await x.sync();
    x.now += 90 * DAY_MS;
    refuseStored(x);
    await x.sync();
    expect(x.state()?.run).toMatchObject({ coveredFrom: x.now, logReadTo: x.now, ssoSeenOn: null });
  });

  test("a refused place after a first pass that was cut", async () => {
    const x = start([CRM]);
    for (let i = 0; i < OKTA_USE_MAX_PAGES * 2 + 1; i += 1) {
      x.log.push(signIn(CRM.id, DANA.id, START + i));
    }
    expect(await x.sync()).toBe(true);
    refuseStored(x);
    expect(await x.sync()).toBe(true);
    expect(x.state()?.run.coveredFrom).toBe(START);
  });

  test("any other failure keeps the place, and says so", async () => {
    const x = start([CRM]);
    await x.sync();
    const place = x.state()?.run.logNext;
    x.now += DAY_MS;
    x.fault = (url) => (url.pathname === "/api/v1/logs" ? status(500) : undefined);
    await failure(x.sync());
    expect(x.state()?.run).toMatchObject({ logNext: place, logReadTo: START });
    expect(x.state()?.run.logGap).toContain("HTTP 500");
    x.fault = () => undefined;
    await x.sync();
    expect(x.state()?.run.logGap).toBeNull();
  });

  test("a page without a next one is an error", async () => {
    const x = start([CRM]);
    x.fault = (url) => (url.pathname === "/api/v1/logs" ? Response.json([]) : undefined);
    expect((await failure(x.sync())).message).toContain("names no next page of its own");
  });

  const whole = signIn(CRM.id, DANA.id, START + 1);
  test.each([
    ["no application", { ...whole, target: [{ id: "0ua1", type: "AppUser" }] }],
    ["no target", { ...whole, target: undefined }],
    ["no person", { ...whole, actor: {} }],
    ["no time", { ...whole, published: "yesterday" }],
    ["nothing", {}],
  ])("a sign-in with %s: the watch has a gap", async (_name, event) => {
    const x = start([CRM]);
    await x.sync();
    x.now += DAY_MS;
    x.log.push(event);
    await x.sync();
    expect(x.state()?.run).toMatchObject({ coveredFrom: x.now, logReadTo: x.now });
  });
});

describe("a planted decoy (I69)", () => {
  test("in a person's name: the application is left out whole until it is gone", async () => {
    const x = start([CRM, saml("0oa2", [DANA])]);
    await x.sync();
    const planted = plantForTest();
    x.now += DAY_MS;
    x.apps = [saml("0oa1", [DANA, { id: "00u4", name: planted.github }]), saml("0oa2", [DANA])];
    await x.sync();
    expect(named(x)).toMatchObject({ heldBack: true, assignments: [] });
    expect(named(x, "0oa2")).toMatchObject({ heldBack: false });
    expect(planted.sightings().length).toBeGreaterThan(0);
    x.now += 6 * 3_600_000;
    x.fault = (url) => (url.pathname.endsWith("0oa1/users") ? status(500) : undefined);
    await x.sync();
    expect(named(x)?.heldBack).toBe(true);
    x.now += 6 * 3_600_000;
    x.fault = () => undefined;
    x.apps = [CRM];
    await x.sync();
    expect(named(x)).toMatchObject({ heldBack: false, label: "CRM" });
    expect(named(x)?.assignments.map((a) => a.firstSeenAt)).toEqual([x.now, x.now, x.now]);
  });

  test("in the label: the label is not stored either", async () => {
    const x = start([CRM]);
    await x.sync();
    const planted = plantForTest();
    x.now += DAY_MS;
    x.apps = [saml("0oa1", [DANA], `CRM ${planted.github}`)];
    await x.sync();
    expect(named(x)).toMatchObject({ heldBack: true, label: "", assignments: [] });
    x.now += DAY_MS;
    x.apps = [CRM];
    await x.sync();
    expect(named(x)).toMatchObject({ heldBack: false, label: "CRM" });
  });
});

describe("stopping, removing and turning off", () => {
  test("a run that is stopped stores nothing more, and a later one asks nothing", async () => {
    const x = start([CRM]);
    x.fault = (url) => {
      if (url.pathname.endsWith("/users")) void x.syncable.stop();
      return undefined;
    };
    expect(await x.sync()).toBe(false);
    expect(named(x)?.assignments).toEqual([]);
    x.asked.length = 0;
    expect(await x.sync()).toBe(false);
    expect(x.asked).toEqual([]);
    const store = oktaAccessStore(x.db, AbortSignal.abort());
    expect(() => store.startLog(1)).toThrow();
  });

  test("rows erased in mid-run do not come back, and the next run reads again", async () => {
    const x = start([CRM]);
    x.fault = () => {
      eraseOktaAccessForService(x.db, "okta");
      return undefined;
    };
    await x.sync();
    expect(x.state()).toBeUndefined();
    x.fault = () => undefined;
    await x.sync();
    expect(x.state()).toBeDefined();
  });

  test("the rows go with Okta or with the sync, and with nothing else", async () => {
    const x = start([CRM]);
    for (const service of ["okta", "okta_access"]) {
      await x.sync();
      eraseOktaAccessForService(x.db, "aws");
      expect(x.state()).toBeDefined();
      eraseOktaAccessForService(x.db, service);
      expect(x.state()).toBeUndefined();
      expect(x.db.query("SELECT * FROM okta_access_assignment").all()).toEqual([]);
    }
  });

  test("turned off in a running gateway: refused and erased; a section with a mistake erases nothing", () => {
    let erased = 0;
    const with_ = (config: Parameters<typeof createOktaAccessSyncable>[0]["config"]) =>
      createOktaAccessSyncable({
        config,
        openStore: () => {
          throw new Error("no store is opened");
        },
        erase: () => {
          erased += 1;
        },
      });
    const { config } = start([]);
    expect(with_(() => ({ kind: "ok", config })).preflight?.()).toBeNull();
    const refused = with_(() => ({ kind: "error", message: "typo" })).preflight?.();
    expect(refused).toContain("typo");
    expect(erased).toBe(0);
    const off = with_(() => ({ kind: "ok", config: { ...config, okta: false } }));
    expect(off.preflight?.()).toBe(OKTA_OFF_REASON);
    expect(erased).toBe(1);
    expect([OKTA_OFF_REASON, refused, "by the owner", null].map(isOktaAccessRefusal)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});

test("only the applications whose sign-ins all pass through Okta are judged", () => {
  const modes = [
    "SAML_2_0",
    "SAML_1_1",
    "WS_FEDERATION",
    "OPENID_CONNECT",
    "BOOKMARK",
    "BASIC_AUTH",
  ];
  const rows = [...modes, undefined].map((signOnMode, i) => ({ id: `a${String(i)}`, signOnMode }));
  const { judged, others } = appsOf(rows);
  expect(judged.map((a) => a.mode)).toEqual(["SAML_2_0", "SAML_1_1", "WS_FEDERATION"]);
  expect(judged[0]?.label).toBe("a0");
  expect(others).toBe(4);
});

test("what an assignment does not say is not known", () => {
  expect(assignmentOf({ id: "00u1", scope: "TEAM", created: "soon" })).toEqual({
    userId: "00u1",
    userName: null,
    scope: null,
    status: null,
    createdAt: null,
  });
});

test("an address with a user name in it is no page of ours", () => {
  expect(oktaPageAddress(`https://a@acme.okta.com/api/v1/logs`, ORG, "/api/v1/logs")).toBeNull();
});
