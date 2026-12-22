import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { openBrowserLane } from "./browser.ts";
import { buildChromiumLaunchPolicy } from "./browser-launch.ts";
import type { CdpSocket } from "./cdp-session.ts";
import {
  countSent,
  egressRows,
  makeDb,
  PROFILE,
  rejection,
  sentMethods,
  setupBrowserTests,
  startFakeBrowser,
  until,
} from "./testing/browser.test-helpers.ts";

const { openLanes, servers, openAgainstFake } = setupBrowserTests();

/**
 * The guards against a renderer that lies about its own protocol payloads.
 *
 * Every value in this block crosses a process boundary from a browser executing
 * attacker-controlled script, so it is `unknown` no matter that the gateway wrote the command that
 * produced it (non-negotiable 7). These are the branches that keep a malformed or hostile payload
 * from crashing the lane or, worse, from being read as a well-formed one — and they are the last
 * place a test suite tends to reach, which is exactly why they are written out here rather than
 * left to whatever the happy path happens to touch.
 */
describe("openBrowserLane — malformed protocol payloads fail safe", () => {
  test("a STRING stderr chunk is scanned like a Buffer one", async () => {
    // `child.stderr` emits Buffers in production; a stream in string mode (or a test double) emits
    // strings. The banner scan must not depend on which.
    const fake = startFakeBrowser();
    servers.push(fake);
    const child = new EventEmitter() as unknown as ChildProcess;
    const stderr = new EventEmitter();
    Object.assign(child, {
      stderr,
      // Emits `exit`, for the same reason `fakeChild` does: `close()` AWAITS the process going
      // away, so a fake that only records the signal sits out both grace periods (7s) and times
      // the afterEach hook out.
      kill: () => {
        queueMicrotask(() => child.emit("exit", 0));
        return true;
      },
    });
    queueMicrotask(() => stderr.emit("data", `DevTools listening on ${fake.url}\n`));
    const lane = await openBrowserLane(
      {
        launch: buildChromiumLaunchPolicy({ profileDir: PROFILE }),
        executablePath: "/fake/chrome",
        db: makeDb(),
        sessionId: "s",
        target: { navigateOrigins: [], scriptOrigins: [] },
      },
      {
        spawnBrowser: () => child,
        connect: (url) => new WebSocket(url) as unknown as CdpSocket,
        ensureProfileDir: () => {},
        launchTimeoutMs: 5_000,
      },
    );
    openLanes.push(lane);
    expect(lane.isAlive()).toBe(true);
  });

  test("an evaluate result with NO result field reads as empty, never as undefined text", async () => {
    // `stringResult`/`rawValue` both guard the nested `result.value` shape. A page cannot make
    // `readText()` or `domSnapshot()` return a non-string.
    const { lane } = await openAgainstFake({
      configure: (f) => f.respondWith("Runtime.evaluate", {}),
    });
    expect(await lane.readText()).toBe("");
    expect(await lane.domSnapshot()).toBe("");
    expect(await lane.observe("#x")).toBeNull();
  });

  test("an evaluate result whose value is not a string reads as empty", async () => {
    const { lane } = await openAgainstFake({
      configure: (f) => f.respondWith("Runtime.evaluate", { result: { value: 42 } }),
    });
    expect(await lane.readText()).toBe("");
    expect(await lane.observe("#x")).toBeNull();
  });

  test("click REFUSES when the page returns no click point at all", async () => {
    const { lane } = await openAgainstFake({
      configure: (f) => f.respondWith("Runtime.evaluate", { result: {} }),
    });
    expect(await rejection(lane.click("#go"))).toMatch(/could not resolve a click point/);
  });

  test("click REFUSES a box whose coordinates are not numbers", async () => {
    // A hostile page can return any JSON. Dispatching a mouse event at `NaN`/`"5"` would either
    // throw deep inside CDP or click somewhere unrelated.
    const { lane } = await openAgainstFake({
      configure: (f) =>
        f.respondWith("Runtime.evaluate", {
          result: { value: JSON.stringify({ x: "5", y: null, w: 10, h: 10 }) },
        }),
    });
    expect(await rejection(lane.click("#go"))).toMatch(/no element matched/);
  });

  test("a frameNavigated event with a malformed frame leaves the origin unchanged", async () => {
    const { lane, fake } = await openAgainstFake();
    fake.emit({
      method: "Page.frameNavigated",
      sessionId: "cdp-session-1",
      params: { frame: "not-an-object" },
    });
    await Bun.sleep(40);
    expect(lane.currentOrigin()).toBeNull();
  });

  test("a paused request with a non-string url/resourceType is still decided, not skipped", async () => {
    // The route falls back to an empty url and `"Other"`, both of which the policy GATES — a
    // malformed interception must never become an allowed one.
    const { fake, db } = await openAgainstFake({ navigateOrigins: ["https://example.com"] });
    fake.emit({
      method: "Fetch.requestPaused",
      sessionId: "cdp-session-1",
      params: { requestId: "r1", resourceType: 42, request: { url: 99 } },
    });
    await until(() => countSent(fake, "Fetch.failRequest") > 0, "Fetch.failRequest");
    const rows = egressRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.result_status).toBe("blocked");
    expect(rows[0]?.destination).toBe("unparseable");
    expect(sentMethods(fake)).toContain("Fetch.failRequest");
  });

  test("navigate ignores load events for a DIFFERENT session or frame", async () => {
    const { lane, fake } = await openAgainstFake({
      configure: (f) => f.respondWith("Page.navigate", { frameId: "f1" }),
    });
    let settled = false;
    const p = lane.navigate("https://example.com/").then(() => {
      settled = true;
    });
    await Bun.sleep(30);
    // Another target's load event, and a SUB-frame finishing — neither ends this navigation.
    fake.emit({ method: "Page.loadEventFired", sessionId: "someone-else", params: {} });
    fake.emit({
      method: "Page.frameStoppedLoading",
      sessionId: "cdp-session-1",
      params: { frameId: "some-other-frame" },
    });
    await Bun.sleep(40);
    expect(settled).toBe(false);
    // The lane's OWN frame finishing does.
    fake.emit({
      method: "Page.frameStoppedLoading",
      sessionId: "cdp-session-1",
      params: { frameId: "f1" },
    });
    await p;
    expect(settled).toBe(true);
  });
});
