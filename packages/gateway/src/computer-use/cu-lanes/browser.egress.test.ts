import { describe, expect, test } from "bun:test";
import {
  countSent,
  egressRows,
  makeDb,
  sentMethods,
  setupBrowserTests,
  until,
} from "./testing/browser.test-helpers.ts";

const { openAgainstFake } = setupBrowserTests();

describe("openBrowserLane — the browser egress class (I29)", () => {
  test("an ALLOWED request appends an authorized row naming its ORIGIN, then continues", async () => {
    const { fake, db } = await openAgainstFake({ navigateOrigins: ["https://example.com"] });
    fake.emit({
      method: "Fetch.requestPaused",
      sessionId: "cdp-session-1",
      params: {
        requestId: "r1",
        resourceType: "Document",
        request: { url: "https://example.com/login?token=SECRET" },
      },
    });
    await until(() => countSent(fake, "Fetch.continueRequest") > 0, "Fetch.continueRequest");
    const rows = egressRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.destination).toBe("https://example.com");
    expect(rows[0]?.result_status).toBe("authorized");
    expect(rows[0]?.method).toBe("browser.request");
    // The URL, and therefore its query string, never reaches the ledger.
    expect(rows[0]?.payload_summary).not.toContain("SECRET");
    expect(sentMethods(fake)).toContain("Fetch.continueRequest");
  });

  test("a BLOCKED request appends a blocked row and is failed, never continued", async () => {
    const { fake, db } = await openAgainstFake({ navigateOrigins: ["https://example.com"] });
    fake.emit({
      method: "Fetch.requestPaused",
      sessionId: "cdp-session-1",
      params: {
        requestId: "r1",
        resourceType: "XHR",
        request: { url: "https://evil.example/collect" },
      },
    });
    await until(() => countSent(fake, "Fetch.failRequest") > 0, "Fetch.failRequest");
    const rows = egressRows(db);
    expect(rows[0]?.result_status).toBe("blocked");
    expect(rows[0]?.destination).toBe("https://evil.example");
    expect(sentMethods(fake)).toContain("Fetch.failRequest");
    expect(sentMethods(fake)).not.toContain("Fetch.continueRequest");
  });

  test("the RAW CDP resource type reaches the ledger, PascalCase and all", async () => {
    // The guard maps `"XHR"` onto `"xhr"` for the policy decision, but an operator reading a
    // blocked row must see what the protocol actually said, not the word the guard substituted.
    const { fake, db } = await openAgainstFake();
    fake.emit({
      method: "Fetch.requestPaused",
      sessionId: "cdp-session-1",
      params: {
        requestId: "r1",
        resourceType: "XHR",
        request: { url: "https://elsewhere.example/x" },
      },
    });
    await until(() => egressRows(db).length > 0, "an egress row");
    expect(egressRows(db)[0]?.payload_summary.startsWith("XHR:")).toBe(true);
  });

  test("a PascalCase Document to an approved origin is ALLOWED, not gated as unrecognised", async () => {
    // The live defect the guard closed: under the old unguarded cast every CDP type missed both
    // policy sets, so the page's own document was blocked and the lane rendered nothing.
    const { fake, db } = await openAgainstFake({ navigateOrigins: ["https://example.com"] });
    for (const [id, type] of [
      ["r1", "Document"],
      ["r2", "Stylesheet"],
      ["r3", "Image"],
    ] as const) {
      fake.emit({
        method: "Fetch.requestPaused",
        sessionId: "cdp-session-1",
        params: { requestId: id, resourceType: type, request: { url: "https://example.com/a" } },
      });
    }
    // Wait for all three to be ANSWERED: `every` over the rows passed vacuously while none had
    // landed yet, which made a fixed sleep here unable to fail even when the guard was broken.
    await until(
      () => countSent(fake, "Fetch.continueRequest") + countSent(fake, "Fetch.failRequest") === 3,
      "an answer to all three requests",
    );
    expect(countSent(fake, "Fetch.failRequest")).toBe(0);
    expect(egressRows(db).length).toBeGreaterThan(0);
    expect(egressRows(db).every((r) => r.result_status === "authorized")).toBe(true);
  });

  test("requests to the SAME (origin, verdict) pair are deduplicated to one row", async () => {
    const { fake, db } = await openAgainstFake({ navigateOrigins: ["https://example.com"] });
    for (const id of ["r1", "r2", "r3"]) {
      fake.emit({
        method: "Fetch.requestPaused",
        sessionId: "cdp-session-1",
        params: {
          requestId: id,
          resourceType: "Image",
          request: { url: `https://example.com/${id}.png` },
        },
      });
    }
    await until(
      () => countSent(fake, "Fetch.continueRequest") === 3,
      "three Fetch.continueRequest frames",
    );
    expect(egressRows(db)).toHaveLength(1);
    // Every request is still answered, even though only the first was rowed.
    expect(sentMethods(fake).filter((m) => m === "Fetch.continueRequest")).toHaveLength(3);
  });

  test("an APPEND FAILURE fails the request closed AND tears the lane down", async () => {
    // The property the whole class rests on: a zero-row window means no request was made, never
    // that one was made unrecorded. Dropping the table is how a real append failure is simulated.
    const db = makeDb();
    const { lane, fake } = await openAgainstFake({ db, navigateOrigins: ["https://example.com"] });
    db.exec("DROP TABLE egress_ledger");
    fake.emit({
      method: "Fetch.requestPaused",
      sessionId: "cdp-session-1",
      params: {
        requestId: "r1",
        resourceType: "Document",
        request: { url: "https://example.com/" },
      },
    });
    await until(
      () => countSent(fake, "Fetch.failRequest") > 0 && !lane.isAlive(),
      "the failed request and the lane's teardown",
    );
    expect(sentMethods(fake)).toContain("Fetch.failRequest");
    expect(sentMethods(fake)).not.toContain("Fetch.continueRequest");
    // No later request can proceed unrecorded either.
    expect(lane.isAlive()).toBe(false);
  });

  test("an event for a DIFFERENT CDP session is ignored", async () => {
    const { fake, db } = await openAgainstFake();
    fake.emit({
      method: "Fetch.requestPaused",
      sessionId: "someone-elses-session",
      params: {
        requestId: "r1",
        resourceType: "Document",
        request: { url: "https://example.com/" },
      },
    });
    await Bun.sleep(60);
    expect(egressRows(db)).toHaveLength(0);
  });

  test("a malformed paused-request event is ignored rather than rowed or continued", async () => {
    const { fake, db } = await openAgainstFake();
    fake.emit({
      method: "Fetch.requestPaused",
      sessionId: "cdp-session-1",
      params: { requestId: 42, request: null },
    });
    await Bun.sleep(60);
    expect(egressRows(db)).toHaveLength(0);
  });
});
