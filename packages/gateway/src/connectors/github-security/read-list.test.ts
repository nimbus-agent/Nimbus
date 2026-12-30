import { afterEach, describe, expect, test } from "bun:test";
import { decodeAlertMemory } from "./read-state.ts";
import { codeAlert, type RawAlert } from "./testing/alerts.ts";
import { HOUR, iso, MIN, NOW, type World, world } from "./testing/fake-github.ts";

const REPO = "Acme/API";
let w: World;
afterEach(() => w.db.close());

const code = (number: number, over: RawAlert = {}): RawAlert =>
  codeAlert({
    number,
    created_at: iso(NOW - 48 * HOUR),
    updated_at: iso(NOW - 24 * HOUR),
    ...over,
  });
const fixed = (number: number, at: number): RawAlert =>
  code(number, { state: "fixed", fixed_at: iso(at), updated_at: iso(at) });
/** The newest first, as GitHub lists them. */
const newestFirst = (n: number, make: (number: number) => RawAlert): RawAlert[] =>
  Array.from({ length: n }, (_, i) => make(n - i));

const stateOf = (number: number) =>
  w.items().find((i) => i.id === `acme/api#code-${String(number)}`)?.state;
const memory = () =>
  decodeAlertMemory(w.state.cursor, w.state.now)?.repos.find((r) => r.name === REPO)?.lists.code;

describe("a list with more open alerts than are read", () => {
  test("an alert closed while the computer was off is seen to be closed", async () => {
    w = world([REPO]);
    w.github.set(REPO, "code", newestFirst(600, code));
    await w.run();
    expect(stateOf(590)).toBe("open");
    const closed = NOW + 10 * HOUR;
    w.github.set(
      REPO,
      "code",
      newestFirst(600, (n) => (n === 590 ? fixed(n, closed) : code(n))),
    );
    w.state.now = NOW + 30 * HOUR;
    await w.run();
    expect(stateOf(590)).toBe("fixed");
    expect(memory()).toMatchObject({ state: "cut", completeMs: w.state.now });
  });

  test("more changes than are read: it goes on from here, and does not read them again and again", async () => {
    w = world([REPO]);
    w.github.set(REPO, "code", newestFirst(1200, code));
    await w.run();
    const closed = NOW + 10 * HOUR;
    w.github.set(
      REPO,
      "code",
      newestFirst(1200, (n) => (n > 600 ? fixed(n, closed) : code(n))),
    );
    w.state.now = NOW + 30 * HOUR;
    await w.run();
    expect(memory()).toMatchObject({
      state: "cut",
      completeMs: w.state.now,
      wholeMs: w.state.now,
    });
    w.state.now += 61 * MIN;
    await w.run();
    expect(w.github.seen.filter((s) => s.startsWith("acme/api code"))).toEqual([
      "acme/api code changed 1",
    ]);
  });

  test("a change that cannot be read is asked for again", async () => {
    w = world([REPO]);
    w.github.set(REPO, "code", newestFirst(600, code));
    await w.run();
    w.github.answers.set("acme/api code changed 1", () => new Response("", { status: 500 }));
    w.state.now = NOW + 30 * HOUR;
    await w.run();
    expect(memory()).toMatchObject({ state: "failed", completeMs: NOW, wholeMs: null });
  });
});

test("a run the owner asks for reads what is open whole, so a new rating is seen at once", async () => {
  w = world([REPO]);
  w.github.set(REPO, "code", [code(1)]);
  await w.run();
  w.github.set(REPO, "code", [
    code(1, {
      rule: { id: "r", description: "Worse than thought", security_severity_level: "critical" },
    }),
  ]);
  w.state.now += 5 * MIN;
  w.state.forced = true;
  await w.run();
  const row = w.db
    .query("SELECT metadata FROM item WHERE external_id = 'acme/api#code-1'")
    .get() as { metadata: string };
  expect(JSON.parse(row.metadata)).toMatchObject({ severity: "critical" });
});
