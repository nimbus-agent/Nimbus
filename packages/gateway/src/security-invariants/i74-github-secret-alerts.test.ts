/**
 * I74 (Phase 12): a secret GitHub found in a repository never reaches Nimbus. GitHub is asked to leave the value out, and
 * where an answer holds it all the same, or somebody pasted it into a comment, it is in no table, no log and no error.
 * The static half is D60.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { checkGithubSecretAlerts } from "../../../../scripts/structure-audit/invariants/github-secret-alerts.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import {
  codeAlert,
  dependabotAlert,
  type RawAlert,
  secretAlert,
} from "../connectors/github-security/testing/alerts.ts";
import {
  HOUR,
  refusal,
  type World,
  world,
} from "../connectors/github-security/testing/fake-github.ts";

const REPO = "Acme/API";
const LEAK = "zq-leaked-value-74";
const COMMENTS = [
  "dismissed_comment",
  "resolution_comment",
  "closure_request_comment",
  "closure_request_reviewer_comment",
  "push_protection_bypass_request_comment",
  "push_protection_bypass_request_reviewer_comment",
];
const leaky = (make: (over: RawAlert) => RawAlert, over: RawAlert = {}): RawAlert =>
  make({
    secret: LEAK,
    a_field_github_adds_later: LEAK,
    ...Object.fromEntries(COMMENTS.map((key) => [key, `the key was ${LEAK}`])),
    ...over,
  });

let w: World;
beforeEach(() => {
  w = world([REPO]);
});
afterEach(() => w.db.close());

/** Every table that holds the value. */
function holders(): string[] {
  const tables = w.db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  return tables
    .map((t) => t.name)
    .filter((name) => {
      try {
        const rows = w.db.query(`SELECT * FROM "${name}"`).all();
        return JSON.stringify(rows).includes(LEAK);
      } catch {
        return false; // a shadow table of an extension that is not loaded here
      }
    });
}
const said = (): string =>
  JSON.stringify(w.logs, (_key, v: unknown) => (v instanceof Error ? `${v.message}${v.stack}` : v));

describe("I74: a secret GitHub found never reaches Nimbus", () => {
  test("a value GitHub sends all the same is stored nowhere", async () => {
    w.github.set(REPO, "secret", [
      leaky(secretAlert),
      leaky(secretAlert, { number: 5, state: "resolved", resolution: LEAK }),
      leaky(secretAlert, { number: 6, state: LEAK }),
    ]);
    w.github.set(REPO, "code", [
      leaky(codeAlert, {
        most_recent_instance: {
          message: { text: LEAK },
          location: { path: "a.ts", start_line: 1 },
        },
      }),
    ]);
    w.github.set(REPO, "dependabot", [leaky(dependabotAlert)]);
    expect((await w.run()).itemsUpserted).toBe(3);
    w.state.now += 2 * HOUR;
    await w.run();
    expect(holders()).toEqual([]);
    expect(w.state.cursor).not.toContain(LEAK);
    expect(said()).not.toContain(LEAK);
  });

  test.each([
    ["not JSON", () => new Response(`${LEAK} {`)],
    ["not a list", () => Response.json({ secret: LEAK })],
    ["a refusal", () => refusal(404, LEAK)],
    ["a failure", () => new Response(LEAK, { status: 500 })],
    [
      "a broken connection",
      (): Response => {
        throw new Error(LEAK);
      },
    ],
  ])("nor is one in an answer that is %s", async (_name, answer) => {
    for (const list of ["dependabot", "code", "secret"]) {
      w.github.answers.set(`acme/api ${list}`, answer);
    }
    let failure = "";
    try {
      await w.run();
    } catch (err) {
      failure = String(err instanceof Error ? `${err.message}${err.stack}` : err);
    }
    expect(failure).not.toContain(LEAK);
    expect(holders()).toEqual([]);
    expect(said()).not.toContain(LEAK);
  });

  test("every request for leaked secrets asks GitHub to leave the value out", async () => {
    const many = Array.from({ length: 101 }, (_, i) => secretAlert({ number: i + 1 }));
    w.github.set(REPO, "secret", many);
    await w.run();
    // A day later the last alert is gone from the list, so it is asked for by its number.
    w.github.set(REPO, "secret", many.slice(0, 100));
    w.state.now += 25 * HOUR;
    await w.run();
    const asked = w.github.addresses.filter((a) => a.pathname.includes("secret-scanning"));
    expect(asked.map((a) => a.pathname.replace(/^.*secret-scanning/, ""))).toEqual([
      "/alerts",
      "/alerts",
      "/alerts",
      "/alerts/101",
    ]);
    for (const a of asked) expect(a.searchParams.getAll("hide_secret")).toEqual(["true"]);
  });

  test("the source holds to it", async () => {
    const path = "packages/gateway/src/connectors/github-security/alert-request.ts";
    const contents = await read(path);
    expect(checkGithubSecretAlerts([{ relPath: path, contents }])).toEqual([]);
  });
});
