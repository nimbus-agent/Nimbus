import { describe, expect, test } from "bun:test";

import { MAX_INCIDENT_PAGES, MAX_OCCURRENCE_CALLS } from "./gitguardian-sync.ts";
import {
  cursorFor,
  type Handler,
  harness,
  inc,
  isIncidentList,
  isOccurrenceList,
  KEY,
  nextLink,
  occurrence,
  page,
  ROOT,
  recordingFetch,
  runSync,
  storedMeta,
} from "./gitguardian-sync-test-helpers.ts";

const KEYED = { "gitguardian.api_key": KEY };

/** Answers the incident list with `rows` (one page) and occurrence calls with `occ`. */
function api(rows: readonly unknown[], occ: Handler = () => occurrence()): Handler {
  return (u) => (isIncidentList(u) ? page(rows) : occ(u));
}

function occCalls(calls: readonly { url: string }[]): string[] {
  return calls
    .map((c) => new URL(c.url))
    .filter(isOccurrenceList)
    .map((u) => u.searchParams.get("incident_id") ?? "");
}

describe("gitguardian sync: occurrences (G4)", () => {
  test("a first sync attributes the incident and records the synced count", async () => {
    const h = harness(KEYED);
    const f = recordingFetch(api([inc(7, { occurrences_count: 3 })]));
    await runSync(h, f.fetch);
    expect(occCalls(f.calls)).toEqual(["7"]);
    const meta = storedMeta(h.db, 7);
    expect(meta?.["source_full_name"]).toBe("acme/pay");
    expect(meta?.["file_path"]).toBe("src/config.ts");
    expect(meta?.["occurrence_synced_count"]).toBe(3);
    expect(JSON.stringify(meta)).not.toContain("PLANT-");
  });

  test("an unchanged count makes no call and keeps the fields", async () => {
    const h = harness(KEYED);
    await runSync(h, recordingFetch(api([inc(7, { occurrences_count: 3 })])).fetch);
    const f = recordingFetch(api([inc(7, { occurrences_count: 3 })]));
    await runSync(h, f.fetch);
    expect(occCalls(f.calls)).toEqual([]);
    const meta = storedMeta(h.db, 7);
    expect(meta?.["source_full_name"]).toBe("acme/pay");
    expect(meta?.["occurrence_synced_count"]).toBe(3);
  });

  test("an occurrence with no source: fields null, count set, no call next cycle", async () => {
    const h = harness(KEYED);
    const noSource = () => Response.json([{ filepath: null, matches: [{ name: "PLANT-M" }] }]);
    await runSync(h, recordingFetch(api([inc(7, { occurrences_count: 1 })], noSource)).fetch);
    const meta = storedMeta(h.db, 7);
    expect(meta?.["source_full_name"]).toBeNull();
    expect(meta?.["source_url"]).toBeNull();
    expect(meta?.["occurrence_synced_count"]).toBe(1);
    const f = recordingFetch(api([inc(7, { occurrences_count: 1 })]));
    await runSync(h, f.fetch);
    expect(occCalls(f.calls)).toEqual([]);
  });

  test("an empty occurrence list also counts as synced", async () => {
    const h = harness(KEYED);
    await runSync(
      h,
      recordingFetch(api([inc(7, { occurrences_count: 0 })], () => Response.json([]))).fetch,
    );
    expect(storedMeta(h.db, 7)?.["occurrence_synced_count"]).toBe(0);
  });

  test("a changed count makes one call", async () => {
    const h = harness(KEYED);
    await runSync(h, recordingFetch(api([inc(7, { occurrences_count: 3 })])).fetch);
    const f = recordingFetch(api([inc(7, { occurrences_count: 4 })], () => occurrence("acme/new")));
    await runSync(h, f.fetch);
    expect(occCalls(f.calls)).toEqual(["7"]);
    expect(storedMeta(h.db, 7)?.["source_full_name"]).toBe("acme/new");
    expect(storedMeta(h.db, 7)?.["occurrence_synced_count"]).toBe(4);
  });

  test("past the 50-call budget an existing attributed incident keeps its fields and OLD count; next cycle fetches it", async () => {
    const h = harness(KEYED);
    // Cycle 0: incident 999 is attributed at count 1.
    await runSync(
      h,
      recordingFetch(api([inc(999, { occurrences_count: 1 })], () => occurrence("acme/old"))).fetch,
    );
    // Cycle 1: 50 new incidents come first and spend the budget; 999's count changed.
    const fresh = Array.from({ length: MAX_OCCURRENCE_CALLS }, (_, i) => inc(i + 1));
    const rows = [...fresh, inc(999, { occurrences_count: 2 })];
    const f = recordingFetch(api(rows, () => occurrence("acme/new")));
    const r = await runSync(h, f.fetch);
    expect(occCalls(f.calls)).toHaveLength(MAX_OCCURRENCE_CALLS);
    expect(occCalls(f.calls)).not.toContain("999");
    expect(r.itemsUpserted).toBe(MAX_OCCURRENCE_CALLS + 1);
    const kept = storedMeta(h.db, 999);
    expect(kept?.["source_full_name"]).toBe("acme/old");
    expect(kept?.["occurrence_synced_count"]).toBe(1);
    expect(kept?.["occurrences_count"]).toBe(2);
    // Cycle 2: the others match their counts, 999 does not, so it is fetched.
    const g = recordingFetch(api(rows, () => occurrence("acme/new")));
    await runSync(h, g.fetch);
    expect(occCalls(g.calls)).toEqual(["999"]);
    expect(storedMeta(h.db, 999)?.["source_full_name"]).toBe("acme/new");
  });

  test("open incidents are served before resolved ones", async () => {
    const h = harness(KEYED);
    const rows = [
      inc(1, { status: "RESOLVED" }),
      inc(2, { status: "IGNORED" }),
      inc(3, { status: "TRIGGERED" }),
      inc(4, { status: "ASSIGNED" }),
    ];
    const f = recordingFetch(api(rows));
    const r = await runSync(h, f.fetch);
    expect(occCalls(f.calls)).toEqual(["3", "4", "1", "2"]);
    expect(r.itemsUpserted).toBe(4);
  });

  test.each([
    ["a 500", () => new Response("PLANT-ERR", { status: 500 })],
    ["truncated JSON", () => new Response('[{"source": "PLANT-ERR', { status: 200 })],
    ["[1]", () => new Response("[1]", { status: 200 })],
  ])("%s carries forward for that incident only and logs no PLANT-", async (_n, bad) => {
    const h = harness(KEYED);
    await runSync(
      h,
      recordingFetch(
        api([inc(1, { occurrences_count: 1 }), inc(2, { occurrences_count: 1 })], () =>
          occurrence("acme/old"),
        ),
      ).fetch,
    );
    const f = recordingFetch(
      api([inc(1, { occurrences_count: 2 }), inc(2, { occurrences_count: 2 })], (u) =>
        u.searchParams.get("incident_id") === "1" ? bad() : occurrence("acme/new"),
      ),
    );
    const r = await runSync(h, f.fetch);
    expect(occCalls(f.calls)).toEqual(["1", "2"]);
    expect(storedMeta(h.db, 1)?.["source_full_name"]).toBe("acme/old");
    expect(storedMeta(h.db, 1)?.["occurrence_synced_count"]).toBe(1);
    expect(storedMeta(h.db, 2)?.["source_full_name"]).toBe("acme/new");
    expect(r.cursor).toBe(cursorFor(null));
    expect(h.logs.join("\n")).not.toContain("PLANT-");
  });

  test.each([429])(
    "a %d stops occurrence calls and ends the walk after the page with that page's cursor",
    async (status) => {
      const h = harness(KEYED);
      const f = recordingFetch((u) => {
        if (isOccurrenceList(u)) {
          return u.searchParams.get("incident_id") === "11"
            ? new Response("PLANT-ERR", { status })
            : occurrence();
        }
        const c = u.searchParams.get("cursor");
        if (c === null) return page([inc(10)], nextLink(`${ROOT}/incidents/secrets?cursor=p2`));
        return page([inc(11), inc(12)], nextLink(`${ROOT}/incidents/secrets?cursor=p3`));
      });
      const r = await runSync(h, f.fetch);
      expect(occCalls(f.calls)).toEqual(["10", "11"]);
      expect(f.calls.filter((c) => isIncidentList(new URL(c.url)))).toHaveLength(2);
      expect(r.cursor).toBe(cursorFor("p2"));
      expect(r.itemsUpserted).toBe(3);
      expect(storedMeta(h.db, 12)?.["occurrence_synced_count"]).toBeNull();
      expect(h.logs.join("\n")).not.toContain("PLANT-");
    },
  );

  test("a 429 stop on page 1 returns the incoming cursor", async () => {
    const h = harness(KEYED);
    const incoming = cursorFor("S");
    const f = recordingFetch(api([inc(1)], () => new Response("no", { status: 429 })));
    const r = await runSync(h, f.fetch, incoming);
    expect(r.cursor).toBe(incoming);
    expect(r.itemsUpserted).toBe(1);
  });

  test("a cross-origin 302 on a first-page occurrence call fails the run", async () => {
    const h = harness(KEYED);
    const f = recordingFetch((u) => {
      if (isOccurrenceList(u)) {
        return new Response(null, { status: 302, headers: { Location: "https://evil.example/o" } });
      }
      return u.searchParams.get("cursor") === null
        ? page([inc(1)], nextLink(`${ROOT}/incidents/secrets?cursor=p2`))
        : page([inc(2)]);
    });
    await expect(runSync(h, f.fetch, cursorFor("S"))).rejects.toThrow(
      "gitguardian occurrences: the service answered with a redirect, which is not followed",
    );
    expect(f.calls.every((c) => new URL(c.url).host === "api.gitguardian.com")).toBe(true);
  });

  test.each([null, "junk"])(
    "a stop on page 1 with incoming %p returns it verbatim",
    async (incoming) => {
      const h = harness(KEYED);
      const f = recordingFetch(api([inc(1)], () => new Response("no", { status: 429 })));
      const r = await runSync(h, f.fetch, incoming);
      expect(r.cursor).toBe(incoming);
      expect(r.itemsUpserted).toBe(1);
    },
  );

  /** Page 1 holds incident 1 (next: p2); page 2 holds incident 2 (next: p3); occurrence calls for 2 answer `bad`. */
  function twoPages(bad: () => Response): Handler {
    return (u) => {
      if (isOccurrenceList(u)) {
        return u.searchParams.get("incident_id") === "2" ? bad() : occurrence();
      }
      const c = u.searchParams.get("cursor");
      if (c === null) return page([inc(1)], nextLink(`${ROOT}/incidents/secrets?cursor=p2`));
      if (c === "p2") return page([inc(2)], nextLink(`${ROOT}/incidents/secrets?cursor=p3`));
      return page([inc(3)]);
    };
  }

  test("a cross-origin 302 on a page-2 occurrence call: http error resuming from page 2, page 1 kept", async () => {
    const h = harness(KEYED);
    const f = recordingFetch(
      twoPages(
        () => new Response(null, { status: 302, headers: { Location: "https://evil.example/o" } }),
      ),
    );
    const r = await runSync(h, f.fetch, cursorFor(null));
    expect(r.cursor).toBe(cursorFor("p2"));
    expect(r.itemsUpserted).toBe(1);
    expect(storedMeta(h.db, 1)).not.toBeNull();
    expect(storedMeta(h.db, 2)).toBeNull();
    expect(f.calls.every((c) => new URL(c.url).host === "api.gitguardian.com")).toBe(true);
  });

  test("a 429 on a page-2 occurrence call: the walk ends with page 2's cursor, pages 1-2 kept", async () => {
    const h = harness(KEYED);
    const f = recordingFetch(twoPages(() => new Response("PLANT-ERR", { status: 429 })));
    const r = await runSync(h, f.fetch);
    expect(r.cursor).toBe(cursorFor("p2"));
    expect(r.itemsUpserted).toBe(2);
    expect(storedMeta(h.db, 1)?.["source_full_name"]).toBe("acme/pay");
    expect(storedMeta(h.db, 2)?.["occurrence_synced_count"]).toBeNull();
    expect(f.calls.filter((c) => isIncidentList(new URL(c.url)))).toHaveLength(2);
    expect(h.logs.join("\n")).not.toContain("PLANT-");
  });

  /** Three pages (incidents 1, 2, 3); every occurrence call answers `status`. */
  function threePages(status: number): Handler {
    return (u) => {
      if (isOccurrenceList(u)) return new Response("PLANT-ERR", { status });
      const c = u.searchParams.get("cursor");
      if (c === null) return page([inc(1)], nextLink(`${ROOT}/incidents/secrets?cursor=p2`));
      if (c === "p2") return page([inc(2)], nextLink(`${ROOT}/incidents/secrets?cursor=p3`));
      return page([inc(3)]);
    };
  }

  test.each([401, 403])(
    "a %d on page 1's occurrence call stops occurrence calls but the walk goes on to the end",
    async (status) => {
      const h = harness(KEYED);
      const f = recordingFetch(threePages(status));
      const r = await runSync(h, f.fetch);
      expect(occCalls(f.calls)).toEqual(["1"]);
      expect(f.calls.filter((c) => isIncidentList(new URL(c.url)))).toHaveLength(3);
      expect(r.itemsUpserted).toBe(3);
      for (const id of [1, 2, 3]) {
        expect(storedMeta(h.db, id)?.["occurrence_synced_count"]).toBeNull();
      }
      // A finished walk resets resume, exactly as when no occurrence call failed.
      expect(r.cursor).toBe(cursorFor(null));
      expect(h.logs.join("\n")).not.toContain("PLANT-");
    },
  );

  test.each([401, 403])(
    "a %d on page 1's occurrence call: the page budget still stops at 10 and saves the next cursor",
    async (status) => {
      const h = harness(KEYED);
      const f = recordingFetch((u) => {
        if (isOccurrenceList(u)) return new Response("x", { status });
        const n = Number(u.searchParams.get("cursor") ?? "0");
        return page([inc(n + 1)], nextLink(`${ROOT}/incidents/secrets?cursor=${n + 1}`));
      });
      const r = await runSync(h, f.fetch);
      expect(occCalls(f.calls)).toEqual(["1"]);
      expect(f.calls.filter((c) => isIncidentList(new URL(c.url)))).toHaveLength(
        MAX_INCIDENT_PAGES,
      );
      expect(r.itemsUpserted).toBe(MAX_INCIDENT_PAGES);
      expect(r.cursor).toBe(cursorFor(String(MAX_INCIDENT_PAGES)));
    },
  );

  test("an incident with occurrences_count null whose call failed is fetched again next cycle", async () => {
    const h = harness(KEYED);
    const fail = recordingFetch(
      api([inc(5, { occurrences_count: null })], () => new Response("x", { status: 500 })),
    );
    await runSync(h, fail.fetch);
    expect(occCalls(fail.calls)).toEqual(["5"]);
    const again = recordingFetch(api([inc(5, { occurrences_count: null })]));
    await runSync(h, again.fetch);
    expect(occCalls(again.calls)).toEqual(["5"]);
  });

  test("unreadable stored metadata counts as none", async () => {
    const h = harness(KEYED);
    await runSync(h, recordingFetch(api([inc(7, { occurrences_count: 3 })])).fetch);
    for (const bad of ["not json", "[1]"]) {
      h.db.run("UPDATE item SET metadata = ? WHERE service = 'gitguardian'", [bad]);
      const f = recordingFetch(api([inc(7, { occurrences_count: 3 })]));
      await runSync(h, f.fetch);
      expect(occCalls(f.calls)).toEqual(["7"]);
    }
  });

  test("an incident with no usable id is skipped and makes no call", async () => {
    const h = harness(KEYED);
    const f = recordingFetch(api([inc(0), inc(-1), { ...inc(1), id: "8" }]));
    const r = await runSync(h, f.fetch);
    expect(occCalls(f.calls)).toEqual([]);
    expect(r.itemsUpserted).toBe(0);
  });
});
