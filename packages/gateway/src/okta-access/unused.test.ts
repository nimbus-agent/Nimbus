/** When an Okta assignment counts as unused (I74 (b)): every condition, and both sides of each limit. */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type OktaHarness,
  oktaHarness,
  START,
  saml,
  signIn,
} from "./testing/okta-org.test-helpers.ts";
import {
  DAY_MS,
  type OktaAccessState,
  type StoredAssignment,
  type StoredOktaApp,
} from "./types.ts";
import { reviewOktaAccess } from "./unused.ts";
import { createOktaAccessWatch, oktaAccessNoticeBody } from "./watch.ts";

const NOW = Date.parse("2026-06-15T12:00:00Z");
const FROM = NOW - 30 * DAY_MS;
const FROM_DAY = Math.floor(FROM / DAY_MS);
const TODAY = Math.floor(NOW / DAY_MS);
const HOUR = 3_600_000;

const PERSON: StoredAssignment = {
  userId: "00u1",
  userName: "Dana",
  scope: "USER",
  status: "ACTIVE",
  createdAt: 0,
  firstSeenAt: FROM,
  lastUsedOn: null,
};
const APP: StoredOktaApp = {
  appId: "0oa1",
  label: "CRM",
  mode: "SAML_2_0",
  assignedAt: NOW,
  gap: null,
  heldBack: false,
  noticedAt: null,
  assignments: [PERSON],
};
const RUN: OktaAccessState["run"] = {
  origin: "https://acme.okta.com",
  logNext: null,
  logReadTo: NOW,
  coveredFrom: FROM,
  ssoSeenOn: TODAY,
  logGap: null,
  appsAt: NOW,
  appsGap: null,
  otherApps: 0,
  noticeAt: null,
};
interface Change {
  readonly person?: Partial<StoredAssignment>;
  readonly app?: Partial<StoredOktaApp>;
  readonly run?: Partial<OktaAccessState["run"]>;
  readonly ignore?: readonly string[];
}
function verdictOf({ person, app, run, ignore = [] }: Change): string {
  const state = {
    run: { ...RUN, ...run },
    apps: [{ ...APP, ...app, assignments: [{ ...PERSON, ...person }] }],
  };
  const review = reviewOktaAccess(state, { unusedDays: 30, oktaIgnore: ignore }, NOW);
  if (review.data !== "fresh") return review.data;
  const [one] = review.apps;
  return one?.state === "judged" ? (one.assignments[0]?.verdict.state ?? "") : (one?.state ?? "");
}

describe("the rules", () => {
  test.each([
    ["everything holds, just", {}, "unused"],
    ["seen a moment later", { person: { firstSeenAt: FROM + 1 } }, "early"],
    ["assigned again since", { person: { createdAt: FROM + 1 } }, "early"],
    ["Okta does not say when", { person: { createdAt: null } }, "unused"],
    ["the log is covered a moment less", { run: { coveredFrom: FROM + 1 } }, "early"],
    ["used the day the time began", { person: { lastUsedOn: FROM_DAY } }, "used"],
    ["used the day before it", { person: { lastUsedOn: FROM_DAY - 1 } }, "unused"],
    ["used today, watched for a day", { person: { lastUsedOn: TODAY, firstSeenAt: NOW } }, "used"],
    ["provisioned", { person: { status: "PROVISIONED" } }, "unused"],
    ["suspended", { person: { status: "SUSPENDED" } }, "status"],
    ["no status", { person: { status: null } }, "status"],
    ["the person ignored by name", { ignore: ["dana"] }, "ignored"],
    ["the person ignored by id", { ignore: ["00U1"] }, "ignored"],
    ["the application ignored by label", { ignore: ["crm"] }, "ignored"],
    ["the application ignored by id", { ignore: ["0oa1"] }, "ignored"],
    ["a decoy in it", { app: { heldBack: true } }, "held_back"],
    ["people never read", { app: { assignedAt: null } }, "waiting"],
    ["the last read of them failed", { app: { gap: "HTTP 500" } }, "waiting"],
    ["people read just under 48 hours ago", { app: { assignedAt: NOW - 48 * HOUR + 1 } }, "unused"],
    ["people read 48 hours ago", { app: { assignedAt: NOW - 48 * HOUR } }, "waiting"],
    ["applications read 48 hours ago", { run: { appsAt: NOW - 48 * HOUR } }, "stale"],
    ["the log read 48 hours ago", { run: { logReadTo: NOW - 48 * HOUR } }, "stale"],
    ["no applications read", { run: { appsAt: null } }, "none"],
    ["no log read", { run: { logReadTo: null } }, "none"],
    ["nobody ever signed in to anything", { run: { ssoSeenOn: null } }, "silent"],
    ["the last sign-in of anybody is too old", { run: { ssoSeenOn: FROM_DAY } }, "silent"],
    ["or just new enough", { run: { ssoSeenOn: FROM_DAY + 1 } }, "unused"],
    [
      "nobody signed in yet, and the watch is young",
      { run: { ssoSeenOn: null, coveredFrom: NOW } },
      "early",
    ],
  ] satisfies [string, Change, string][])("%s", (_name, change, verdict) => {
    expect(verdictOf(change)).toBe(verdict);
  });

  test("the time is counted back from what the log was read to, not from now", () => {
    const run = { logReadTo: NOW - HOUR, coveredFrom: FROM - HOUR };
    expect(verdictOf({ run, person: { firstSeenAt: FROM - HOUR } })).toBe("unused");
    expect(verdictOf({ run })).toBe("early");
  });

  test("an ignored name that is nobody's is told, once something was read", () => {
    const state = { run: RUN, apps: [APP] };
    const rules = { unusedDays: 30, oktaIgnore: ["dana", "dana@acme.example"] };
    expect(reviewOktaAccess(state, rules, NOW).ignoredNothing).toEqual(["dana@acme.example"]);
    const empty = { run: { ...RUN, appsAt: null }, apps: [] };
    expect(reviewOktaAccess(empty, rules, NOW).ignoredNothing).toEqual([]);
  });
});

describe("over the real sync", () => {
  let h: OktaHarness | undefined;
  afterEach(() => h?.db.close());
  const PEOPLE = [
    { id: "00u1", name: "dana" },
    { id: "00u2", name: "eli" },
  ];

  test("a month: one who signs in is used, one who does not is unused from day 30 on", async () => {
    const x = oktaHarness([saml("0oa1", PEOPLE)]);
    h = x;
    await x.syncFor(29, () => x.log.push(signIn("0oa1", "00u1", x.now)));
    expect([x.verdict("0oa1", "00u1"), x.verdict("0oa1", "00u2")]).toEqual(["used", "early"]);
    x.now += DAY_MS;
    x.log.push(signIn("0oa1", "00u1", x.now));
    await x.sync();
    expect([x.verdict("0oa1", "00u1"), x.verdict("0oa1", "00u2")]).toEqual(["used", "unused"]);
  });

  test("one notification a day at most, and only a shown one is remembered", async () => {
    const shown: string[] = [];
    let works = false;
    const x: OktaHarness = oktaHarness([saml("0oa1", PEOPLE), saml("0oa2", PEOPLE)], {
      watch: createOktaAccessWatch({
        state: () => x.state(),
        rules: () => x.config,
        notify: async (_title, body) => {
          shown.push(body);
          return works;
        },
      }),
    });
    h = x;
    await x.syncFor(30, () => x.log.push(signIn("0oa1", "00u1", x.now)));
    expect(shown).toEqual([oktaAccessNoticeBody(2)]);
    works = true;
    x.now += HOUR;
    await x.sync();
    expect(shown).toHaveLength(2);
    x.now += 2 * DAY_MS;
    await x.sync();
    expect(shown).toHaveLength(2);
    expect(shown.join()).not.toMatch(/0oa1|dana|eli/);
  });

  test("one shown while the gateway stops is remembered", async () => {
    let stopped: Promise<void> | undefined;
    const x: OktaHarness = oktaHarness([saml("0oa1", PEOPLE), saml("0oa2", PEOPLE)], {
      watch: createOktaAccessWatch({
        state: () => x.state(),
        rules: () => x.config,
        notify: async () => {
          stopped = x.syncable.stop();
          return true;
        },
      }),
    });
    h = x;
    await x.syncFor(30, () => x.log.push(signIn("0oa1", "00u1", x.now)));
    expect(stopped).toBeDefined();
    await stopped;
    expect(x.state()?.run.noticeAt).toBeNumber();
  });

  test("an application that is new to the list waits for the next day's notification", async () => {
    let asked = 0;
    const stored: string[][] = [];
    const watch = (run: Partial<OktaAccessState["run"]>, rules = true) =>
      createOktaAccessWatch({
        state: () => ({ run: { ...RUN, ...run }, apps: [APP] }),
        rules: () => (rules ? { unusedDays: 30, oktaIgnore: [] } : undefined),
        notify: async () => {
          asked += 1;
          return true;
        },
      })({ noticed: (ids) => void stored.push([...ids]) }, NOW);
    await watch({ noticeAt: NOW - DAY_MS + 1 });
    await watch({}, false);
    expect(asked).toBe(0);
    await watch({ noticeAt: NOW - DAY_MS });
    expect(stored).toEqual([["0oa1"]]);
  });

  test("the words", () => {
    expect(oktaAccessNoticeBody(1)).toBe(
      '1 Okta application has people who do not use it. Run "nimbus access unused" to see them.',
    );
    expect(oktaAccessNoticeBody(2)).toStartWith(
      "2 Okta applications have people who do not use them.",
    );
    expect(START % DAY_MS).toBe(DAY_MS / 2);
  });
});
