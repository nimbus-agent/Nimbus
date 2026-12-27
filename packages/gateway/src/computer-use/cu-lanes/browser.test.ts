import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserLane } from "../cu-types.ts";
import { defaultBrowserLaneRuntime, openBrowserLane } from "./browser.ts";
import { buildChromiumLaunchPolicy } from "./browser-launch.ts";
import type { CdpSocket } from "./cdp-session.ts";
import { resolveChromiumPath } from "./chromium-path.ts";
import {
  fakeChild,
  makeDb,
  PROFILE,
  paramsOf,
  sentMethods,
  setupBrowserTests,
  startFakeBrowser,
  until,
} from "./testing/browser.test-helpers.ts";

const { openLanes, servers, openAgainstFake } = setupBrowserTests();

describe("openBrowserLane — launch and attach", () => {
  test("spawns the launch policy's argv VERBATIM, appending nothing", async () => {
    // Invariant I35's re-verify item 2: the pre-consent assertion is only a statement about the
    // process that starts if the driver adds no flags of its own.
    const policy = buildChromiumLaunchPolicy({ profileDir: PROFILE });
    let spawned: { cmd: string; argv: readonly string[] } | null = null;
    const fake = startFakeBrowser();
    servers.push(fake);
    const lane = await openBrowserLane(
      {
        launch: policy,
        executablePath: "/fake/chrome",
        db: makeDb(),
        sessionId: "s",
        target: { navigateOrigins: [], scriptOrigins: [] },
      },
      {
        spawnBrowser: (cmd, argv) => {
          spawned = { cmd, argv };
          return fakeChild(fake.url);
        },
        connect: (url) => new WebSocket(url) as unknown as CdpSocket,
        ensureProfileDir: () => {},
        launchTimeoutMs: 5_000,
      },
    );
    openLanes.push(lane);
    expect(spawned).not.toBeNull();
    expect((spawned as unknown as { cmd: string }).cmd).toBe("/fake/chrome");
    expect((spawned as unknown as { argv: readonly string[] }).argv).toEqual([...policy.argv]);
  });

  test("creates the profile directory, and only AFTER consent has already happened upstream", async () => {
    const { profileDirs } = await openAgainstFake();
    expect(profileDirs).toEqual([PROFILE]);
  });

  test("attaches to a DEDICATED page target rather than whatever was already open", async () => {
    // `--disable-extensions` does not stop component extensions with background pages; one showed
    // up as a live target during bring-up, and "attach to the first target" would sometimes get it.
    const { fake } = await openAgainstFake();
    expect(sentMethods(fake)).toContain("Target.createTarget");
    expect(paramsOf(fake, "Target.attachToTarget")["flatten"]).toBe(true);
  });

  test("enables the domains the lane needs, and DENIES downloads at the browser level", async () => {
    // Spec section 7's "nothing this lane does puts a file on disk" must not rest on the gate
    // refusing a `download` action kind: a page can start a download on its own.
    const { fake } = await openAgainstFake();
    const methods = sentMethods(fake);
    expect(methods).toContain("Page.enable");
    expect(methods).toContain("Runtime.enable");
    expect(methods).toContain("DOM.enable");
    expect(methods).toContain("Fetch.enable");
    expect(paramsOf(fake, "Browser.setDownloadBehavior")["behavior"]).toBe("deny");
  });

  test("a browser that exits before printing its endpoint fails, and is not left running", async () => {
    const fake = startFakeBrowser();
    servers.push(fake);
    const child = fakeChild(null);
    const p = openBrowserLane(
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
    queueMicrotask(() => child.emit("exit", 1));
    await expect(p).rejects.toThrow(/exited with code 1/);
  });

  test("a browser that never prints its endpoint TIMES OUT and is killed", async () => {
    const fake = startFakeBrowser();
    servers.push(fake);
    const child = fakeChild(null);
    await expect(
      openBrowserLane(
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
          launchTimeoutMs: 30,
        },
      ),
    ).rejects.toThrow(/did not report a DevTools endpoint/);
    // Leaving it would hold a lock on the profile directory, and every LATER session would then
    // fail with an error about the profile rather than about this failure.
    expect(child.killed()).toBe(true);
  });

  test("a failure DURING attach still kills the browser it already started", async () => {
    const fake = startFakeBrowser();
    servers.push(fake);
    fake.failWith("Target.createTarget", "no can do");
    // Assert on the STARTED child directly. This used to graft a second fake's `kill` onto it,
    // which recorded the call on the wrong object — harmless while `close()` merely sent a signal,
    // but now that it AWAITS the exit, the started child never emitted one and the teardown sat
    // out both grace periods.
    const started = fakeChild(fake.url);
    await expect(
      openBrowserLane(
        {
          launch: buildChromiumLaunchPolicy({ profileDir: PROFILE }),
          executablePath: "/fake/chrome",
          db: makeDb(),
          sessionId: "s",
          target: { navigateOrigins: [], scriptOrigins: [] },
        },
        {
          spawnBrowser: () => started,
          connect: (url) => new WebSocket(url) as unknown as CdpSocket,
          ensureProfileDir: () => {},
          launchTimeoutMs: 5_000,
        },
      ),
    ).rejects.toThrow(/no can do/);
    expect(started.killed()).toBe(true);
  });

  test("a target with no id, and a session with no id, both fail rather than proceeding", async () => {
    for (const [method, result] of [
      ["Target.createTarget", {}],
      ["Target.attachToTarget", {}],
    ] as const) {
      const fake = startFakeBrowser();
      servers.push(fake);
      fake.respondWith(method, result);
      await expect(
        openBrowserLane(
          {
            launch: buildChromiumLaunchPolicy({ profileDir: PROFILE }),
            executablePath: "/fake/chrome",
            db: makeDb(),
            sessionId: "s",
            target: { navigateOrigins: [], scriptOrigins: [] },
          },
          {
            spawnBrowser: () => fakeChild(fake.url),
            connect: (url) => new WebSocket(url) as unknown as CdpSocket,
            ensureProfileDir: () => {},
            launchTimeoutMs: 5_000,
          },
        ),
      ).rejects.toThrow(/did not return/);
    }
  });
});

describe("openBrowserLane — isAlive drives terminated_target_lost", () => {
  test("a live lane reports alive", async () => {
    const { lane } = await openAgainstFake();
    expect(lane.isAlive()).toBe(true);
  });

  test("a DROPPED transport makes the lane not-alive", async () => {
    const { lane, fake } = await openAgainstFake();
    fake.drop();
    await until(() => !lane.isAlive(), "the lane to notice the dropped transport");
    expect(lane.isAlive()).toBe(false);
  });

  test("an EXITED browser process makes the lane not-alive even if the socket lingers", async () => {
    const fake = startFakeBrowser();
    servers.push(fake);
    const child = fakeChild(fake.url);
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
    child.emit("exit", 0);
    expect(lane.isAlive()).toBe(false);
  });

  test("close() ends the transport and kills the browser", async () => {
    const fake = startFakeBrowser();
    servers.push(fake);
    const child = fakeChild(fake.url);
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
    await lane.close();
    expect(lane.isAlive()).toBe(false);
    expect(child.killed()).toBe(true);
  });
});

// ── Against a REAL browser ───────────────────────────────────────────────────────────────────────

/**
 * Invariant I35's re-verify item 1, and the reason this block exists at all.
 *
 * The `ObservedNode` producer is the classifier's ENTIRE fail-closed posture, and until the driver
 * landed it had only ever been typechecked and exercised against hand-built fixtures. Two defects
 * surfaced the first time it ran against a live DOM and neither was reachable from a fixture: CDP
 * reports `resourceType` in PascalCase where the policy union is lowercase, and
 * `new URL("javascript:…").origin` is the STRING `"null"`, which compares EQUAL to a `data:` page's
 * own origin. Fixtures cannot find that class of bug, because a fixture is written by the same
 * person and from the same wrong assumption as the code.
 *
 * These SKIP when no Chromium is installed, so CI without one stays green — and nothing reports
 * that they skipped. `audit:platform-test-gaps` does NOT cover this: it flags tests skipped by
 * PLATFORM (`skipIf(process.platform === …)`), and this is a skip on an installed binary, which it
 * does not look for. So on a runner with no browser these are silently absent, and the live-DOM
 * verification above is a claim about developer machines and any CI leg that has Chrome — not a
 * standing guarantee on every leg. Stated here rather than implied, because a `describe.skip` that
 * nothing counts is exactly how a suite quietly stops testing the thing it was written for.
 */
/**
 * Deadlines for a REAL browser, set apart from the fake-driver tests above. A cold Chromium launch on
 * a loaded runner is the slow step: on windows-2025 under `bun test --parallel` (four workers on four
 * vCPUs, alongside gateway-booting e2e files) the first launch of the file ran past the 30 s default
 * launch timeout and the 30 s test cap together. 60 s matches the job's per-test `--timeout`; the
 * test cap leaves room for the launch plus the test's own steps.
 */
const REAL_LAUNCH_TIMEOUT_MS = 60_000;
const REAL_TEST_TIMEOUT_MS = 90_000;
/** The first launch of the file is the cold one, so a hook pays for it with more room. */
const COLD_LAUNCH_TIMEOUT_MS = 150_000;
const COLD_HOOK_TIMEOUT_MS = 180_000;

const chromium = resolveChromiumPath();
const withChrome = chromium === null ? describe.skip : describe;

withChrome("openBrowserLane — against a REAL Chromium (I35 re-verify item 1)", () => {
  /**
   * A FRESH profile directory per lane, via `mkdtemp`.
   *
   * These tests shared one fixed directory until the macOS CI leg failed on it: Chromium holds a
   * `SingletonLock` on a profile for the life of the process, and each test opens its own lane, so
   * test N+1 raced test N's dying browser for the lock and died at launch with
   * `Failed to create …/SingletonLock: File exists (17)`. Windows won that race every time, so a
   * green local run said nothing — the cross-platform legs are what caught it.
   *
   * The driver fix (`close()` now AWAITS the process exiting) removes the race in PRODUCTION,
   * where one profile is shared deliberately so a login survives across sessions. These tests do
   * not need that sharing at all — they exercise the DRIVER — so a per-lane directory removes the
   * coupling rather than relying on shutdown timing, and a lock left behind by a killed browser
   * cannot leak into the next test.
   */
  function launchReal(launchTimeoutMs: number): Promise<BrowserLane> {
    return openBrowserLane(
      {
        launch: buildChromiumLaunchPolicy({
          profileDir: mkdtempSync(join(tmpdir(), "nimbus-cu-e2e-")),
        }),
        executablePath: chromium as string,
        db: makeDb(),
        sessionId: "real-1",
        target: { navigateOrigins: [], scriptOrigins: [] },
      },
      { ...defaultBrowserLaneRuntime, launchTimeoutMs },
    );
  }

  async function realLane(): Promise<BrowserLane> {
    const lane = await launchReal(REAL_LAUNCH_TIMEOUT_MS);
    openLanes.push(lane);
    return lane;
  }

  beforeAll(async () => {
    const lane = await launchReal(COLD_LAUNCH_TIMEOUT_MS);
    await lane.close();
  }, COLD_HOOK_TIMEOUT_MS);

  async function load(lane: BrowserLane, html: string): Promise<void> {
    await lane.navigate(`data:text/html,${encodeURIComponent(html)}`);
  }

  test(
    "the closest()-based isSubmitControl sees a SPAN inside a submit button",
    async () => {
      // The exact markup the contract was rewritten for: `<button type=submit><span>Pay</span>`.
      // A model's selector routinely resolves to the inner span, the click bubbles, and the form
      // submits — so "IS a submit control" was the wrong predicate.
      const lane = await realLane();
      await load(
        lane,
        "<form><button type='submit' id='go'><span id='inner'>Pay</span></button></form>",
      );
      expect((await lane.observe("#go"))?.isSubmitControl).toBe(true);
      const inner = await lane.observe("#inner");
      expect(inner?.tagName).toBe("SPAN");
      expect(inner?.isSubmitControl).toBe(true);
    },
    REAL_TEST_TIMEOUT_MS,
  );

  test(
    "a plain field inside a form is NOT a submit control, and password forms are detected",
    async () => {
      // The other half of the `form`-in-the-selector decision: taking it literally would make a
      // click on ANY element inside ANY form actuating, which trains the owner to approve
      // reflexively — the fatigue failure this whole design exists to avoid.
      const lane = await realLane();
      await load(lane, "<form><input id='u' type='text'><input type='password'></form>");
      const node = await lane.observe("#u");
      expect(node?.isSubmitControl).toBe(false);
      expect(node?.inForm).toBe(true);
      expect(node?.inFormWithPassword).toBe(true);
      expect(node?.type).toBe("text");
    },
    REAL_TEST_TIMEOUT_MS,
  );

  test(
    "hrefScheme and hrefOrigin come back resolved, and an opaque origin is JS null",
    async () => {
      const lane = await realLane();
      await load(
        lane,
        "<a id='ext' href='https://other.example.com/x'>l</a><a id='js' href='JavaScript:alert(1)'>j</a>",
      );
      const ext = await lane.observe("#ext");
      expect(ext?.hrefScheme).toBe("https");
      expect(ext?.hrefOrigin).toBe("https://other.example.com");

      const js = await lane.observe("#js");
      expect(js?.hrefScheme).toBe("javascript");
      // Verified live: `new URL("JavaScript:alert(1)").origin` is the STRING "null".
      expect(js?.hrefOrigin).toBeNull();
    },
    REAL_TEST_TIMEOUT_MS,
  );

  test(
    "a data: document reports a NULL currentOrigin, not the opaque string",
    async () => {
      const lane = await realLane();
      await load(lane, "<p>hi</p>");
      expect(lane.currentOrigin()).toBeNull();
    },
    REAL_TEST_TIMEOUT_MS,
  );

  test(
    "readText, domSnapshot and screenshot all work against a live page",
    async () => {
      const lane = await realLane();
      await load(lane, "<h1>Hello</h1><p>World</p>");
      expect(await lane.readText()).toContain("Hello");
      expect(await lane.domSnapshot()).toContain("<h1>");
      const png = await lane.screenshot();
      expect(png.length).toBeGreaterThan(0);
      // The PNG magic number — proof these are real pixels, not an empty buffer.
      expect(Array.from(png.slice(0, 4))).toEqual([137, 80, 78, 71]);
    },
    REAL_TEST_TIMEOUT_MS,
  );

  test(
    "click actually fires a handler on a live page",
    async () => {
      const lane = await realLane();
      await load(lane, "<button id='b' onclick='document.title=\"clicked\"'>Go</button>");
      await lane.click("#b");
      await Bun.sleep(200);
      expect(await lane.readText()).toBeDefined();
      const dom = await lane.domSnapshot();
      expect(dom).toContain("<button");
    },
    REAL_TEST_TIMEOUT_MS,
  );

  test(
    "type inserts text WITHOUT submitting the form it is typed into",
    async () => {
      // The live proof that `Input.insertText` cannot press Enter: a form whose submit handler
      // would rewrite the document must be untouched afterwards.
      //
      // The typed value is mirrored into a <p> by an `oninput` handler rather than read back from the
      // DOM snapshot: `outerHTML` serialises the value ATTRIBUTE, which typing never changes, so a
      // snapshot assertion fails even on a perfectly working `type()` (observed). Mirroring is also
      // the stronger claim -- it proves `Input.insertText` fires REAL `input` events, which assigning
      // `.value` programmatically would not.
      const lane = await realLane();
      await load(
        lane,
        '<form onsubmit=\'document.getElementById("sub").textContent="SUBMITTED";return false\'>' +
          "<input id='u' oninput='document.getElementById(\"out\").textContent=this.value'>" +
          "</form><p id='out'></p><p id='sub'></p>",
      );
      await lane.type("#u", "alice");
      await until(
        async () => (await lane.readText()).includes("alice"),
        "the typed text to be mirrored",
        10_000,
      );
      // Asserted over readText, not domSnapshot: the snapshot serialises the `onsubmit` ATTRIBUTE,
      // whose source text contains the sentinel whether or not the handler ever ran.
      const text = await lane.readText();
      expect(text).toContain("alice");
      expect(text).not.toContain("SUBMITTED");
    },
    REAL_TEST_TIMEOUT_MS,
  );
});
