import { expect, test } from "bun:test";

import { minutesBackTo } from "./atlassian-api-sync-helpers.ts";
import {
  describeWithFetchRestore,
  type SyncTestFetchParams,
} from "./connector-sync-test-helpers.ts";
import { createJiraSyncable } from "./jira-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { credCtx, makeIssue } from "./testing/jira-sync.test-helpers.ts";

const MIN = 60_000;
const floorText = (ms: number): string =>
  new Date(ms).toISOString().slice(0, 16).replaceAll("-", "/").replace("T", " ");

/** Where a search starts, as Jira reads it for an account `offsetHours` from UTC. */
function searchStart(jql: string, offsetHours: number, nowMs: number): number {
  const back = /^updated >= -(\d+)m /.exec(jql);
  if (back !== null) return nowMs - Number(back[1]) * MIN;
  const written = /"(\d{4})\/(\d{2})\/(\d{2}) (\d{2}:\d{2})"/.exec(jql);
  if (written === null) throw new Error(`not a search this fake knows: ${jql}`);
  const asUtc = Date.parse(`${written[1]}-${written[2]}-${written[3]}T${written[4]}:00Z`);
  return asUtc - offsetHours * 60 * MIN;
}

describeWithFetchRestore("jira-sync: the account's time zone", () => {
  test.each([-8, -5, 0, 2, 9])(
    "UTC%i: what changed since the last sync is indexed, what is older is not indexed again",
    async (offsetHours) => {
      const now = Date.now();
      const issues = [
        makeIssue({ id: "1", key: "NIM-1", updated: new Date(now - 65 * MIN).toISOString() }),
        makeIssue({ id: "2", key: "NIM-2", updated: new Date(now - 30 * MIN).toISOString() }),
      ];
      globalThis.fetch = (async (
        _input: SyncTestFetchParams[0],
        init?: SyncTestFetchParams[1],
      ): Promise<Response> => {
        const { jql } = JSON.parse(String(init?.body)) as { jql: string };
        const from = searchStart(jql, offsetHours, now);
        const found = issues.filter(
          (i) => Date.parse((i["fields"] as { updated: string }).updated) >= from,
        );
        return new Response(JSON.stringify({ issues: found, isLast: true }), { status: 200 });
      }) as unknown as typeof fetch;

      const cursor = encodeNimbusJsonCursor("nimbus-jra1:", {
        v: 1,
        floorJql: floorText(now - 60 * MIN),
        snapAt: now,
        ocAt: now,
        alAt: now,
      });
      const { ctx } = credCtx();
      const r = await createJiraSyncable({ ensureJiraMcpRunning: async () => {} }).sync(
        ctx,
        cursor,
      );
      expect(r.itemsUpserted).toBe(1);
    },
  );
});

test("minutesBackTo rounds up, adds its margin, and never goes below it", () => {
  expect(minutesBackTo(0, 90_000)).toBe(12);
  expect(minutesBackTo(0, 0)).toBe(10);
  expect(minutesBackTo(MIN, 0)).toBe(10);
});
