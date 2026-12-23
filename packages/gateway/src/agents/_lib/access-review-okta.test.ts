import { afterEach, describe, expect, test } from "bun:test";

import {
  type FakePerson,
  type OktaHarness,
  oktaHarness,
  saml,
  signIn,
} from "../../okta-access/testing/okta-org.test-helpers.ts";
import { DAY_MS } from "../../okta-access/types.ts";
import { runAccessReview } from "../access-review.ts";
import { UNESCAPED_LINK } from "./__fixtures__/security-seed.ts";
import { oktaKnowsTarget } from "./access-review-okta.ts";
import { contractViolations } from "./brief-contract.ts";
import { renderAccessReview } from "./render.ts";

let h: OktaHarness | undefined;
afterEach(() => h?.db.close());
function start(...args: Parameters<typeof oktaHarness>): OktaHarness {
  h = oktaHarness(...args);
  return h;
}

interface Ask {
  readonly target?: string;
  readonly aws?: boolean;
  readonly ignore?: readonly string[];
  readonly syncProblem?: string;
}
function briefOf(x: OktaHarness, { target, aws = false, ignore = [], syncProblem }: Ask = {}) {
  const brief = runAccessReview({
    aws,
    state: undefined,
    okta: { state: x.state(), syncProblem: syncProblem ?? null },
    rules: { ...x.config, oktaIgnore: ignore },
    terraformRepoOf: () => null,
    target,
    syncProblem: null,
    now: x.now,
  });
  const text = renderAccessReview(brief);
  expect(contractViolations(brief, text)).toEqual([]);
  return { brief, text };
}

const DANA = { id: "00u1", name: "dana" };
const ELI = { id: "00u2", name: "eli", scope: "GROUP" };
const FAY = { id: "00u3", name: "fay", status: "SUSPENDED" };
const GUS = { id: "00u4", scope: "TEAM" };
const APPS = [
  saml("0oa1", [DANA, ELI, FAY, GUS], "CRM"),
  saml("0oa2", [DANA, ELI], "Payroll"),
  saml("0oa3", [DANA], "Wiki"),
  { ...saml("0oa4", []), signOnMode: "OPENID_CONNECT" },
];
/** Dana signs in to the CRM and the wiki, and once to payroll; nobody else to anything. */
async function month(days = 30): Promise<OktaHarness> {
  const x = start(APPS);
  await x.syncFor(days, (day) => {
    x.log.push(signIn("0oa1", "00u1", x.now), signIn("0oa3", "00u1", x.now));
    if (day === 0) x.log.push(signIn("0oa2", "00u1", x.now));
  });
  return x;
}

describe("what it lists", () => {
  test("the applications with the most unused assignments first, and how each came to be", async () => {
    const x = await month(32);
    const { brief, text } = briefOf(x);
    expect(brief.okta?.apps.rows.map((a) => a.label)).toEqual(["CRM", "Payroll"]);
    expect(text).toContain("# Unused access · Okta\n");
    expect(text).toContain("Okta: 4 assignments in 2 applications unused for 30 days or more.");
    expect(text).toContain("1 application not judged: only SAML and WS-Federation");
    expect(text).toContain("- eli (through a group): no sign-in since 2026-01-01");
    expect(text).toContain("- 00u4 (how they were assigned is not known): no sign-in");
    expect(text).toContain("- dana (assigned directly): last sign-in 2026-01-01");
    expect(text).toContain("1 person signed in. 1 person not judged");
    expect(text).toContain("take them out of the group");
    expect(text).toContain("## Before you remove a person");
    expect(text).not.toMatch(/AWS|Wiki|- fay|Unused permissions/);
  });

  test("before the time is over: how many, and from when", async () => {
    const { text } = briefOf(await month(10));
    expect(text).toContain("nobody is known to have left an application unused for 30 days");
    expect(text).toContain("3 unused so far; the first can count from 2026-01-31.");
    expect(text).toContain("## Unused Okta applications\n\nNone known.");
  });

  test("one application: everyone who does not use it, also those that do not count yet", async () => {
    const { text } = briefOf(await month(10), { target: "crm" });
    expect(text).toContain("# Unused access · Okta · crm");
    expect(text).toContain("Nobody here is known not to use it.\n\nUnused so far:");
    expect(text).toContain(
      "- eli (through a group): no sign-in since 2026-01-01; counts from 2026-01-31",
    );
    expect(text).not.toContain("### Payroll");
  });

  test("one person: their own assignments and nobody else's", async () => {
    const x = await month(32);
    const { brief, text } = briefOf(x, { target: "DANA" });
    expect(brief.okta?.apps.rows.map((a) => [a.label, a.assigned])).toEqual([
      ["Payroll", 1],
      ["CRM", 1],
      ["Wiki", 1],
    ]);
    expect(text).not.toContain("eli");
    const state = x.state();
    if (state === undefined) throw new Error("nothing stored");
    expect(["00u1", "PAYROLL", "0oa1", "nobody"].map((t) => oktaKnowsTarget(state, t))).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  test("beside AWS, both have their part", async () => {
    const { text } = briefOf(await month(), { aws: true });
    expect(text).toContain("# Unused access · AWS account · Okta");
    expect(text).toContain("## Unused permissions");
    expect(text).toContain("## Unused Okta applications");
  });

  test("forty people of an application, and forty applications", async () => {
    const people: FakePerson[] = Array.from({ length: 42 }, (_, i) => ({ id: `u${String(i)}` }));
    const apps = Array.from({ length: 41 }, (_, i) =>
      saml(`a${String(i)}`, i === 0 ? people : [DANA]),
    );
    const x = start(apps);
    await x.sync();
    x.now += 30 * DAY_MS;
    x.log.push(signIn("a0", "00u1", x.now));
    await x.sync();
    const { text } = briefOf(x);
    expect(text).toContain("- and 2 more");
    expect(text).toContain("And 1 application more.");
  });

  test("a hostile label or name is text, not markup", async () => {
    const evil = "[x](https://evil.example) `code`\n## Gaps";
    const x = start([saml("0oa1", [{ id: "00u1", name: evil }], evil)]);
    await x.sync();
    x.log.push(signIn("0oa9", "00u9", x.now + 30 * DAY_MS));
    x.now += 30 * DAY_MS;
    await x.sync();
    const { text } = briefOf(x);
    expect(text).toContain("### ");
    expect(text).not.toMatch(UNESCAPED_LINK);
    expect(text.split("\n").filter((l) => l === "## Gaps")).toEqual([]);
  });
});

describe("what it cannot say", () => {
  const nothing = "Okta: nothing can be said now.";

  test("before the first read, and why the sync is not running", () => {
    const { text } = briefOf(start([]), { syncProblem: "The read of Okta is paused." });
    expect(text).toContain("_The read of Okta is paused._");
    expect(text).toContain("have not been read yet");
    expect(text).toContain(nothing);
  });

  test("a read that is too old", async () => {
    const x = await month();
    x.now += 3 * DAY_MS;
    const { text } = briefOf(x);
    expect(text).toContain("last read whole up to 2026-01-31 at best");
    expect(text).toContain(nothing);
  });

  test("a log that shows nobody at all", async () => {
    const x = start(APPS);
    await x.syncFor(30);
    const { text } = briefOf(x);
    expect(text).toContain("shows no sign-in to any application since 2026-01-01");
    expect(text).toContain(nothing);
  });

  test("an ignored name that is nobody's, and what is ignored", async () => {
    const x = await month();
    const { text } = briefOf(x, { ignore: ["eli", "Payroll", "eli@acme.example"] });
    expect(text).toContain("okta_ignore names nothing here: eli@acme.example.");
    expect(text).not.toContain("- eli");
    expect(text).not.toContain("### Payroll");
    expect(briefOf(x, { ignore: ["Payroll"], target: "Payroll" }).text).toContain(
      "Not judged: you ignore it.",
    );
    const many = Array.from({ length: 21 }, (_, i) => `n${String(i)}`);
    expect(briefOf(x, { ignore: many }).text).toContain(" and 1 more.");
  });

  test("lists and logs that failed are gaps, and an application whose list failed is not judged", async () => {
    const x = await month();
    x.fault = (url) =>
      url.pathname.endsWith("0oa1/users") || url.pathname.endsWith("/logs")
        ? new Response("", { status: 500 })
        : undefined;
    x.now += 6 * 3_600_000;
    await x.sync().catch(() => undefined);
    const { text } = briefOf(x);
    expect(text).toContain("1 Okta applications whose assignments were not read whole");
    expect(text).toContain(
      "The last read of Okta's sign-ins failed: okta: the system log could not",
    );
    x.fault = () => new Response("", { status: 500 });
    x.now += 6 * 3_600_000;
    await x.sync().catch(() => undefined);
    expect(briefOf(x).text).toContain("The last read of Okta's applications failed");
  });
});
