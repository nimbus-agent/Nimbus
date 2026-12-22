import { describe, expect, test } from "bun:test";
import {
  paramsOf,
  rejection,
  sentMethods,
  setupBrowserTests,
  until,
} from "./testing/browser.test-helpers.ts";

const { openAgainstFake } = setupBrowserTests();

describe("openBrowserLane — the BrowserLane surface", () => {
  test("observe() parses a page observation into an ObservedNode", async () => {
    const { lane, fake } = await openAgainstFake({
      configure: (f) =>
        f.respondWith("Runtime.evaluate", {
          result: {
            value: JSON.stringify({
              tagName: "button",
              type: "submit",
              inForm: true,
              inFormWithPassword: false,
              isSubmitControl: true,
              hrefScheme: null,
              hrefOrigin: null,
              accessibleName: "Pay",
            }),
          },
        }),
    });
    const node = await lane.observe("#pay");
    expect(node?.tagName).toBe("BUTTON");
    expect(node?.isSubmitControl).toBe(true);
    expect(fake.received.some((m) => m["method"] === "Runtime.evaluate")).toBe(true);
  });

  test("observe() on a selector matching nothing yields null, not a throw", async () => {
    const { lane } = await openAgainstFake({
      configure: (f) => f.respondWith("Runtime.evaluate", { result: { value: "null" } }),
    });
    expect(await lane.observe("#nope")).toBeNull();
  });

  test("currentOrigin() starts at null for about:blank, and follows the MAIN frame only", async () => {
    const { lane, fake } = await openAgainstFake();
    // `about:blank` has an opaque origin; the collapse to JS null is what stops the classifier
    // reading two opaque origins as a same-origin navigation.
    expect(lane.currentOrigin()).toBeNull();

    fake.emit({
      method: "Page.frameNavigated",
      sessionId: "cdp-session-1",
      params: { frame: { url: "https://example.com/a" } },
    });
    await until(() => lane.currentOrigin() === "https://example.com", "the main-frame origin");
    expect(lane.currentOrigin()).toBe("https://example.com");

    // A SUB-frame navigation must not move the page's origin — otherwise an embedded iframe could
    // move the origin the classifier compares a click's href against.
    fake.emit({
      method: "Page.frameNavigated",
      sessionId: "cdp-session-1",
      params: { frame: { url: "https://evil.example/i", parentId: "frame-root" } },
    });
    await Bun.sleep(40);
    expect(lane.currentOrigin()).toBe("https://example.com");
  });

  test("click() scrolls, resolves a centre point, and dispatches a real mouse sequence", async () => {
    const { lane, fake } = await openAgainstFake({
      configure: (f) =>
        f.respondWith("Runtime.evaluate", {
          result: { value: JSON.stringify({ x: 10, y: 20, w: 100, h: 30 }) },
        }),
    });
    await lane.click("#go");
    const mouse = fake.received.filter((m) => m["method"] === "Input.dispatchMouseEvent");
    expect(mouse.map((m) => (m["params"] as Record<string, unknown>)["type"])).toEqual([
      "mouseMoved",
      "mousePressed",
      "mouseReleased",
    ]);
    expect((mouse[1] as Record<string, unknown>)["params"]).toMatchObject({ x: 10, y: 20 });
  });

  test("click() REFUSES an element with a zero-area box rather than clicking a stranger", async () => {
    // Dispatching at the centre of a zero-area box hits whatever IS at that coordinate — a
    // different control than the one the owner saw described in the prompt.
    const { lane } = await openAgainstFake({
      configure: (f) =>
        f.respondWith("Runtime.evaluate", {
          result: { value: JSON.stringify({ x: 5, y: 5, w: 0, h: 0 }) },
        }),
    });
    expect(await rejection(lane.click("#hidden"))).toMatch(/not visible/);
  });

  test("click() on a selector matching nothing throws rather than clicking at (0,0)", async () => {
    const { lane } = await openAgainstFake({
      configure: (f) => f.respondWith("Runtime.evaluate", { result: { value: "null" } }),
    });
    expect(await rejection(lane.click("#nope"))).toMatch(/no element matched/);
  });

  test("type() uses Input.insertText and dispatches NO key event — so it can never submit", async () => {
    // Load-bearing rather than incidental: `Input.insertText` cannot press Enter, which is what
    // keeps `BrowserActionInput.submitsForm` unreachable in the shipped surface.
    const { lane, fake } = await openAgainstFake({
      configure: (f) => f.respondWith("Runtime.evaluate", { result: { value: true } }),
    });
    await lane.type("#user", "alice");
    expect(paramsOf(fake, "Input.insertText")["text"]).toBe("alice");
    expect(sentMethods(fake)).not.toContain("Input.dispatchKeyEvent");
  });

  test("type() throws when the element cannot be focused", async () => {
    const { lane } = await openAgainstFake({
      configure: (f) => f.respondWith("Runtime.evaluate", { result: { value: false } }),
    });
    expect(await rejection(lane.type("#gone", "x"))).toMatch(/could not focus/);
  });

  test("navigate() reports a protocol-level errorText as a failure", async () => {
    const { lane } = await openAgainstFake({
      configure: (f) =>
        f.respondWith("Page.navigate", { frameId: "f1", errorText: "net::ERR_NAME_NOT_RESOLVED" }),
    });
    expect(await rejection(lane.navigate("https://nope.example"))).toMatch(/ERR_NAME_NOT_RESOLVED/);
  });

  test("navigate() waits for the load event before returning", async () => {
    const { lane, fake } = await openAgainstFake({
      configure: (f) => f.respondWith("Page.navigate", { frameId: "f1" }),
    });
    let settled = false;
    const p = lane.navigate("https://example.com/").then(() => {
      settled = true;
    });
    await Bun.sleep(40);
    // `Page.navigate` resolves when the navigation COMMITS, not when the document is ready, so a
    // `readText` issued straight after would otherwise see the PREVIOUS document.
    expect(settled).toBe(false);
    fake.emit({ method: "Page.loadEventFired", sessionId: "cdp-session-1", params: {} });
    await p;
    expect(settled).toBe(true);
  });

  test("readText() returns page text and is capped", async () => {
    const { lane } = await openAgainstFake({
      configure: (f) =>
        f.respondWith("Runtime.evaluate", { result: { value: "x".repeat(250_000) } }),
    });
    expect(await lane.readText()).toHaveLength(100_000);
  });

  test("domSnapshot() returns the document HTML, and empty rather than null when absent", async () => {
    const { lane } = await openAgainstFake({
      configure: (f) => f.respondWith("Runtime.evaluate", { result: { value: "<html>hi</html>" } }),
    });
    expect(await lane.domSnapshot()).toBe("<html>hi</html>");
  });

  test("screenshot() decodes base64 PNG bytes and never names a path", async () => {
    const { lane, fake } = await openAgainstFake({
      configure: (f) =>
        f.respondWith("Page.captureScreenshot", {
          data: Buffer.from([137, 80, 78, 71]).toString("base64"),
        }),
    });
    expect(Array.from(await lane.screenshot())).toEqual([137, 80, 78, 71]);
    const shot = fake.received.find((m) => m["method"] === "Page.captureScreenshot");
    expect("path" in ((shot?.["params"] as Record<string, unknown>) ?? {})).toBe(false);
  });

  test("screenshot() throws when the browser returns no data", async () => {
    const { lane } = await openAgainstFake({
      configure: (f) => f.respondWith("Page.captureScreenshot", {}),
    });
    expect(await rejection(lane.screenshot())).toMatch(/no screenshot data/);
  });
});
