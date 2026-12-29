import { describe, expect, test } from "bun:test";
import { httpFailed } from "../../sync/request-failed.ts";
import { RateLimitError } from "../../sync/types.ts";
import { DowntimeLookup, monitorsToAsk, parseDowntimeMatches } from "./datadog-downtimes.ts";
import type { MonitoringAnswer } from "./monitoring-request.ts";

const G = "service:checkout,env:prod";
const match = (groups: unknown, scope: unknown = "env:prod") => ({
  type: "downtime_match",
  id: "d",
  attributes: { groups, scope, start: "2026-12-29T00:00:00+00:00", end: null },
});
const body = (data: unknown[], total = data.length): string =>
  JSON.stringify({ data, meta: { page: { total_filtered_count: total } } });
const ok = (text: string, status = 200): MonitoringAnswer => ({ status, text, serverNowMs: null });

/** A lookup that has asked about `ids`, each answered by `answer`. */
async function asked(ids: readonly string[], answer: (id: string) => MonitoringAnswer) {
  const requests: string[] = [];
  const warned: string[] = [];
  const lookup = new DowntimeLookup(
    async (id) => {
      requests.push(id);
      return answer(id);
    },
    (why) => warned.push(why),
  );
  await lookup.read(ids);
  return { lookup, requests, warned };
}
const muted = async (text: string, group = G, grouped = true) =>
  (await asked(["7"], () => ok(text))).lookup.muteOf("7", group, grouped);

describe("whether a group is muted", () => {
  test("no downtime matches the monitor", async () => {
    expect(await muted(body([]))).toBe("no");
  });

  test("a downtime names the group, in any order of its tags", async () => {
    expect(await muted(body([match(["service:cart", "env:prod, service:checkout"])]))).toBe("yes");
  });

  test("a downtime names other groups only", async () => {
    expect(await muted(body([match(["service:cart,env:prod"])]))).toBe("no");
  });

  test("a downtime names one tag of the group: that may mean this group", async () => {
    expect(await muted(body([match(["service:checkout"])]))).toBe("unknown");
  });

  test("a downtime without groups: all of it, or a scope that is not read", async () => {
    for (const none of [undefined, null, []]) {
      expect(await muted(body([match(none, "*")]))).toBe("yes");
      expect(await muted(body([match(none)]))).toBe("unknown");
      expect(await muted(body([match(none)]), "*", false)).toBe("yes");
    }
  });

  test("a monitor without groups is muted by every downtime that matches it", async () => {
    expect(await muted(body([match(["service:checkout"])]), "*", false)).toBe("yes");
  });

  test("the second of two downtimes counts as much as the first", async () => {
    expect(await muted(body([match(null), match([G])]))).toBe("yes");
  });

  test("a list that is cut says nothing about what it does not name", async () => {
    const some = Array.from({ length: 30 }, (_, i) => match([`service:x${String(i)}`]));
    expect(await muted(body(some, 35))).toBe("unknown");
    expect(await muted(body([...some, match([G])], 35))).toBe("yes");
  });
});

describe("an answer of another shape", () => {
  test.each([
    ["<html>"],
    ["[]"],
    ["{}"],
    ['{"data":{}}'],
    [body([5])],
    [body([{}])],
    [body([match("service:checkout")])],
    [body([match([5])])],
  ])("%s", async (text) => {
    expect(parseDowntimeMatches(text)).toBeNull();
    expect(await muted(text)).toBe("unknown");
  });

  test("a list that does not say how long it is counts as complete", async () => {
    expect(await muted(JSON.stringify({ data: [] }))).toBe("no");
  });
});

describe("the requests", () => {
  const ids = Array.from({ length: 21 }, (_, i) => String(i));

  test("a monitor that was not asked about is unknown", async () => {
    const { lookup, requests, warned } = await asked(["0"], () => ok(body([])));
    expect(requests).toEqual(["0"]);
    expect([lookup.muteOf("0", G, true), lookup.muteOf("1", G, true)]).toEqual(["no", "unknown"]);
    expect(warned).toEqual([]);
  });

  test("up to 20 are asked in every run; of more, the first 15 and 5 others in turn", () => {
    const run = (n: number) => n * 2 * 60_000;
    for (const count of [0, 17, 20]) {
      expect(monitorsToAsk(ids.slice(0, count), run(3))).toEqual(ids.slice(0, count));
    }
    const many = Array.from({ length: 32 }, (_, i) => String(i));
    const asks = [0, 1, 2, 3].map((n) => monitorsToAsk(many, run(n)));
    for (const a of asks) {
      expect(a.slice(0, 15)).toEqual(many.slice(0, 15));
      expect(new Set(a).size).toBe(20);
    }
    expect(new Set(asks.flat()).size).toBe(32);
  });

  test("a Datadog that hangs is asked twice, not twenty times", async () => {
    const { requests } = await asked(ids, () => {
      throw httpFailed("datadog downtimes", 599);
    });
    expect(requests).toEqual(["0", "1"]);
  });

  test.each([401, 403])("HTTP %d ends the asking, with one word about it", async (status) => {
    const { lookup, requests, warned } = await asked(ids, () => ok("secret", status));
    expect(requests).toEqual(["0"]);
    expect(lookup.muteOf("0", G, true)).toBe("unknown");
    expect(warned).toEqual([`HTTP ${String(status)}`]);
  });

  test("asked too often ends it too, and does not fail the run", async () => {
    const { lookup, requests, warned } = await asked(ids, (id) => {
      if (id === "1") throw new RateLimitError(new Date(), "datadog downtimes: rate limited (429)");
      return ok(body([]));
    });
    expect(requests).toEqual(["0", "1"]);
    expect([lookup.muteOf("0", G, true), lookup.muteOf("1", G, true)]).toEqual(["no", "unknown"]);
    expect(warned).toHaveLength(1);
  });

  test("any other failure leaves one monitor unknown", async () => {
    const { lookup, requests, warned } = await asked(["a", "b", "c"], (id) => {
      if (id === "a") throw httpFailed("datadog downtimes", 599);
      return id === "b" ? ok("", 500) : ok(body([]));
    });
    expect(requests).toEqual(["a", "b", "c"]);
    expect(["a", "b", "c"].map((id) => lookup.muteOf(id, G, true))).toEqual([
      "unknown",
      "unknown",
      "no",
    ]);
    expect(warned).toEqual([]);
  });
});

test("5,000 groups against 5,000 entries take no time", async () => {
  const names = Array.from({ length: 5_000 }, (_, i) => `service:s,host:${String(i)}`);
  const { lookup } = await asked(["7"], () => ok(body([match(names)])));
  const startedAt = performance.now();
  expect(names.every((n) => lookup.muteOf("7", n, true) === "yes")).toBe(true);
  expect(performance.now() - startedAt).toBeLessThan(1_000);
});
