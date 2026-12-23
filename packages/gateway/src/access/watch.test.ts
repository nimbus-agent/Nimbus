import { afterEach, expect, test } from "bun:test";
import { readAccessState } from "./read.ts";
import { accessStore, eraseAccessReviewForService } from "./store.ts";
import {
  type Account,
  allow,
  arn,
  type Harness,
  harness,
} from "./testing/access-sync.test-helpers.ts";
import { DAY_MS } from "./unused.ts";
import { accessNoticeBody, createAccessWatch } from "./watch.ts";

let h: Harness | undefined;
afterEach(() => h?.db.close());

const TWO: Account = {
  roles: [{ name: "app", attached: ["p", "q"] }],
  policies: [
    { name: "p", document: allow("s3:*") },
    { name: "q", document: allow("sqs:*") },
  ],
};

function start(account: Account = TWO) {
  const x = harness(account, {
    [arn("policy/p")]: { s3: null },
    [arn("policy/q")]: { sqs: null },
  });
  h = x;
  const shown: string[] = [];
  let broken = false;
  let delivers = true;
  const watch = createAccessWatch({
    state: () => readAccessState(x.db),
    rules: () => (broken ? undefined : x.config),
    notify: async (title, body) => {
      if (delivers) shown.push(`${title}: ${body}`);
      return delivers;
    },
  });
  const store = accessStore(x.db, new AbortController().signal);
  return {
    x,
    shown,
    look: () => watch(store, x.now),
    set: (now: { broken?: boolean; delivers?: boolean }) => {
      broken = now.broken ?? broken;
      delivers = now.delivers ?? delivers;
    },
  };
}

test("one notification for all of them, with a number and a command and no name", async () => {
  const { x, shown, look } = start();
  await look();
  await x.syncFor(29);
  await look();
  expect(shown).toEqual([]);
  await x.syncFor(2);
  await look();
  await look();
  await x.syncFor(3);
  await look();
  expect(shown).toEqual([
    'Nimbus: 2 AWS policies have permissions nobody used. Run "nimbus access unused" to see them.',
  ]);
  expect(accessNoticeBody(1)).toStartWith("1 AWS policy has permissions");
});

test("one shown while the gateway stops is remembered; after a removal nothing is written", async () => {
  const { x } = start();
  await x.syncFor(31);
  const stop = new AbortController();
  const store = accessStore(x.db, stop.signal);
  let removed = false;
  let shown = 0;
  const watch = createAccessWatch({
    state: () => readAccessState(x.db),
    rules: () => x.config,
    notify: async () => {
      stop.abort();
      if (removed) eraseAccessReviewForService(x.db, "aws");
      shown += 1;
      return true;
    },
  });
  await watch(store, x.now);
  expect(readAccessState(x.db)?.run.noticeAt).toBe(x.now);
  x.now += DAY_MS;
  await watch(store, x.now);
  expect(shown).toBe(1);

  x.db.run("UPDATE access_policy SET noticed_at = NULL");
  removed = true;
  await expect(watch(store, x.now)).rejects.toThrow();
  expect(shown).toBe(2);
  expect(readAccessState(x.db)).toBeUndefined();
});

test("at most one a day: what came in between is in the next one", async () => {
  const { x, shown, look } = start({ ...TWO, policies: [{ name: "p", document: allow("s3:*") }] });
  await x.sync();
  x.now += DAY_MS / 2;
  x.account = TWO;
  await x.syncFor(29);
  x.now += DAY_MS / 2;
  await x.sync();
  await look();
  expect(shown).toHaveLength(1);
  x.now += DAY_MS / 2;
  await x.sync();
  await look();
  expect(shown).toHaveLength(1);
  x.now += DAY_MS;
  await x.sync();
  await look();
  expect(shown).toHaveLength(2);
  expect(shown[1]).toContain("1 AWS policy has");
});

test("one that was not shown is tried again; a section that cannot be read says nothing", async () => {
  const { x, shown, look, set } = start();
  await x.syncFor(31);
  set({ delivers: false });
  await look();
  set({ delivers: true, broken: true });
  await look();
  expect(shown).toEqual([]);
  set({ broken: false });
  await look();
  expect(shown).toHaveLength(1);
});
