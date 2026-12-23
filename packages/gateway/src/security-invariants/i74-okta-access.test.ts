/**
 * I74 (Phase 12 Wave 4): of a sign-in to an application Nimbus keeps the day of the last one, on the assignment it was
 * made with, and nothing in Okta is changed. The table of rules for "unused" is `okta-access/unused.test.ts`; the static
 * half is D60.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { checkOktaAccess } from "../../../../scripts/structure-audit/invariants/okta-access.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { OKTA_LOG_FILTER } from "../connectors/okta-events.ts";
import { plantForTest, unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import {
  type OktaHarness,
  oktaHarness,
  saml,
  signIn,
} from "../okta-access/testing/okta-org.test-helpers.ts";
import { DAY_MS } from "../okta-access/types.ts";

let h: OktaHarness | undefined;
afterEach(() => {
  unplantForTest();
  h?.db.close();
});
const PEOPLE = [
  { id: "00uzq1", name: "dana.zq2" },
  { id: "00uzq3", name: "eli.zq4" },
];
const start = (): OktaHarness => {
  h = oktaHarness([saml("0oa1", PEOPLE)]);
  return h;
};

/** Every table that holds a value of a person or of a sign-in. */
function holders(x: OktaHarness): string[] {
  return x.db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((t) => t.name)
    .filter((name) =>
      /zq\d|secret-login|203\.0\.113/.test(
        JSON.stringify(x.db.query(`SELECT * FROM "${name}"`).all()),
      ),
    );
}

describe("I74: what is kept of a sign-in", () => {
  test("a month of them leaves one day number per assignment, in one table", async () => {
    const x = start();
    await x.syncFor(30, () => x.log.push(signIn("0oa1", "00uzq1", x.now)));
    expect(holders(x)).toEqual(["okta_access_assignment"]);
    const rows = x.db
      .query<{ last_used_on: number | null }, []>("SELECT last_used_on FROM okta_access_assignment")
      .all();
    expect(rows).toEqual([{ last_used_on: Math.floor(x.now / DAY_MS) }, { last_used_on: null }]);
  });

  test("the security event sync still asks for no sign-in that worked", () => {
    expect(OKTA_LOG_FILTER).not.toContain("user.authentication.sso");
  });

  test("a decoy in a name is stored nowhere", async () => {
    const { github } = plantForTest();
    h = oktaHarness([saml("0oa1", [...PEOPLE, { id: "00u5", name: github }])]);
    await h.sync();
    expect(holders(h)).toEqual([]);
  });
});

describe("I74: nothing in Okta is changed, and unused is said only when it is known", () => {
  test("every request of a whole month is a GET of one of three paths", async () => {
    const x = start();
    await x.syncFor(30);
    expect(x.asked.every(({ init }) => init.method === undefined && init.body === undefined)).toBe(
      true,
    );
    expect(new Set(x.asked.map((a) => a.url.pathname))).toEqual(
      new Set(["/api/v1/apps", "/api/v1/apps/0oa1/users", "/api/v1/logs"]),
    );
  });

  test("a day before the time is over nobody is unused; a gap in the log starts it again", async () => {
    const x = start();
    const used = () => x.log.push(signIn("0oa1", "00uzq1", x.now));
    await x.syncFor(29, used);
    expect(x.verdict("0oa1", "00uzq3")).toBe("early");
    x.log.push({ published: "?" });
    x.now += 2 * DAY_MS;
    await x.sync();
    expect(x.verdict("0oa1", "00uzq3")).toBe("early");
    await x.syncFor(30, used);
    expect(x.verdict("0oa1", "00uzq3")).toBe("unused");
  });

  test("the static half: the real files pass, and one changed line does not", async () => {
    const paths = [
      "okta-access/answers.ts",
      "okta-access/log.ts",
      "okta-access/read.ts",
      "okta-access/store.ts",
      "okta-access/sync.ts",
      "okta-access/unused.ts",
      "okta-access/watch.ts",
      "connectors/okta-read.ts",
      "connectors/okta-events.ts",
      "agents/_lib/access-review-okta.ts",
      "commands/data-delete.ts",
      "index/item-store.ts",
    ];
    const files = await Promise.all(
      paths.map(async (path) => {
        const relPath = `packages/gateway/src/${path}`;
        return { relPath, contents: await read(relPath) };
      }),
    );
    expect(checkOktaAccess(files)).toEqual([]);
    const without = files.map((f) => ({
      ...f,
      contents: f.contents.replace("eraseOktaAccessForService(", "other("),
    }));
    expect(checkOktaAccess(without).map((v) => v.rule)).toContain("okta-access-erase");
  });
});
