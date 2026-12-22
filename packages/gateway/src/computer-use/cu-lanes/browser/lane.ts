/** What can be done to an attached page: the `BrowserLane` the gate drives. */

import type { BrowserLane } from "../../cu-types.ts";
import {
  decodeObservation,
  normalizeObservedOrigin,
  observeExpression,
} from "../browser-observe.ts";
import type { CdpConnection, CdpEvent } from "../cdp-session.ts";
import type { BrowserProcess } from "./shutdown.ts";

/** `readText` ceiling. The value crosses into a model prompt; an unbounded page must not. */
const READ_TEXT_MAX_CHARS = 100_000;

function stringResult(result: Record<string, unknown>): string | null {
  const inner = result["result"];
  if (typeof inner !== "object" || inner === null) return null;
  const value = (inner as Record<string, unknown>)["value"];
  return typeof value === "string" ? value : null;
}

/**
 * A FINITE number at `key`, or null when the field is absent, non-numeric, `NaN` or infinite.
 *
 * The bounding box comes back from an untyped CDP payload, so an unusable field means the PAGE
 * did not produce a box a click can be aimed at — a page condition, which is why callers throw
 * their own domain message rather than a `TypeError` about a caller's argument. `NaN` is folded
 * in here deliberately: it survives a bare `typeof v === "number"` check and would otherwise
 * reach `Input.dispatchMouseEvent` as a coordinate.
 */
function finiteFieldOf(o: Record<string, unknown>, key: string): number | null {
  const v = o[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function rawValue(result: Record<string, unknown>): unknown {
  const inner = result["result"];
  return typeof inner === "object" && inner !== null
    ? (inner as Record<string, unknown>)["value"]
    : undefined;
}

/** Follows the lane page's own URL; call before `Page.enable` so no navigation is missed. */
export function trackMainFrameUrl(conn: CdpConnection, sessionId: string): () => string {
  // Track the page's own origin from protocol events, because `BrowserLane.currentOrigin()` is
  // SYNCHRONOUS: the classifier reads it while deciding, and a round trip there would make the
  // decision depend on a value that could change between the read and the classification.
  let currentUrl = "about:blank";
  conn.on((e: CdpEvent) => {
    if (e.sessionId !== sessionId) return;
    if (e.method === "Page.frameNavigated") {
      const frame = e.params["frame"];
      if (typeof frame === "object" && frame !== null) {
        const f = frame as Record<string, unknown>;
        // Main frame only — a sub-frame navigation does not change the page's own origin, and
        // treating it as if it did would let an embedded iframe move the origin the classifier
        // compares a click's href against.
        if (f["parentId"] === undefined && typeof f["url"] === "string") currentUrl = f["url"];
      }
    }
  });
  return () => currentUrl;
}

/** The page a lane is attached to, and the process it runs in. */
export interface AttachedPage {
  readonly activeConn: CdpConnection;
  readonly sessionId: string;
  readonly currentUrl: () => string;
  readonly browser: BrowserProcess;
}

export function createBrowserLane(page: AttachedPage): BrowserLane {
  const { activeConn, sessionId, currentUrl, browser } = page;
  const evaluate = async (expression: string): Promise<Record<string, unknown>> =>
    await activeConn.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);

  /** Resolve a selector to a click point, or throw. Shared by `click`. */
  const centerOf = async (selector: string): Promise<{ x: number; y: number }> => {
    const res = await evaluate(
      `JSON.stringify((function (s) {
        var el = document.querySelector(s);
        if (el === null) return null;
        if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
        var r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      })(${JSON.stringify(selector)}))`,
    );
    const text = stringResult(res);
    if (text === null) throw new Error(`could not resolve a click point for: ${selector}`);
    const box: unknown = JSON.parse(text);
    if (typeof box !== "object" || box === null) {
      throw new Error(`no element matched selector: ${selector}`);
    }
    const b = box as Record<string, unknown>;
    const x = finiteFieldOf(b, "x");
    const y = finiteFieldOf(b, "y");
    const w = finiteFieldOf(b, "w");
    const h = finiteFieldOf(b, "h");
    if (x === null || y === null) {
      throw new Error(`no element matched selector: ${selector}`);
    }
    // A zero-area box is an element that is present in the DOM but not rendered. Dispatching a
    // mouse event at its centre would hit whatever IS at that coordinate — a different control
    // than the one the owner saw described in the prompt. Refuse rather than click a stranger.
    if (w === null || h === null || w <= 0 || h <= 0) {
      throw new Error(`element is not visible and cannot be clicked: ${selector}`);
    }
    return { x, y };
  };

  return {
    observe: async (selector) => {
      const res = await evaluate(observeExpression(selector));
      return decodeObservation(rawValue(res));
    },

    currentOrigin: () => {
      try {
        return normalizeObservedOrigin(new URL(currentUrl()).origin);
      } catch {
        return null;
      }
    },

    click: async (selector) => {
      const { x, y } = await centerOf(selector);
      const base = { x, y, button: "left", clickCount: 1, buttons: 1 };
      await activeConn.send(
        "Input.dispatchMouseEvent",
        { ...base, type: "mouseMoved", buttons: 0 },
        sessionId,
      );
      await activeConn.send(
        "Input.dispatchMouseEvent",
        { ...base, type: "mousePressed" },
        sessionId,
      );
      await activeConn.send(
        "Input.dispatchMouseEvent",
        { ...base, type: "mouseReleased" },
        sessionId,
      );
    },

    type: async (selector, text) => {
      // Focus + select-the-existing-value + `Input.insertText`, which is `fill()` semantics
      // without a synthetic key event anywhere in it. That is load-bearing rather than
      // convenient: `Input.insertText` CANNOT press Enter, so this action can never submit the
      // form it types into, which is exactly the property `BrowserActionInput.submitsForm`
      // documents as "not reachable in the shipped surface yet". A `dispatchKeyEvent`-based
      // implementation would make it reachable and would need the classifier's I7 rule live.
      const focused = await evaluate(
        `(function (s) {
           var el = document.querySelector(s);
           if (el === null) return false;
           el.focus();
           if (typeof el.select === 'function') el.select();
           return document.activeElement === el;
         })(${JSON.stringify(selector)})`,
      );
      if (rawValue(focused) !== true) {
        throw new Error(`could not focus an element for selector: ${selector}`);
      }
      await activeConn.send("Input.insertText", { text }, sessionId);
    },

    navigate: async (url) => {
      const res = await activeConn.send("Page.navigate", { url }, sessionId);
      const errorText = res["errorText"];
      if (typeof errorText === "string" && errorText !== "") {
        throw new Error(`navigation failed: ${errorText}`);
      }
      const frameId = res["frameId"];
      // `Page.navigate` resolves when the navigation COMMITS, not when the document is ready, so
      // a `readText`/`observe` issued straight after would see the previous document. Wait for
      // the main frame's load event, bounded — a page that never fires `load` (a long-polling
      // endpoint, a stalled subresource) must not wedge the action; the DOM is usually usable
      // anyway, so a timeout here proceeds rather than failing the action.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          off();
          resolve();
        }, 15_000);
        const off = activeConn.on((e: CdpEvent) => {
          if (e.sessionId !== sessionId) return;
          if (e.method !== "Page.frameStoppedLoading" && e.method !== "Page.loadEventFired") {
            return;
          }
          if (e.method === "Page.frameStoppedLoading" && e.params["frameId"] !== frameId) return;
          clearTimeout(timer);
          off();
          resolve();
        });
      });
    },

    readText: async () => {
      const res = await evaluate("document.body ? document.body.innerText : ''");
      return (stringResult(res) ?? "").slice(0, READ_TEXT_MAX_CHARS);
    },

    domSnapshot: async () => {
      const res = await evaluate(
        "document.documentElement ? document.documentElement.outerHTML : ''",
      );
      return stringResult(res) ?? "";
    },

    // Returned to the caller in memory and hashed by `performActuation`. NEVER written to disk
    // (spec § 7): `Page.captureScreenshot` returns base64 in the protocol response, and this driver
    // deliberately contains no filesystem write of any kind for it — the enforcement test scans
    // every driver file for every persisting API this repo uses.
    screenshot: async () => {
      const res = await activeConn.send("Page.captureScreenshot", { format: "png" }, sessionId);
      const data = res["data"];
      if (typeof data !== "string") throw new Error("browser returned no screenshot data");
      return Uint8Array.from(Buffer.from(data, "base64"));
    },

    isAlive: () => !browser.hasExited() && activeConn.isOpen(),

    close: async () => {
      activeConn.close();
      // AWAITED: `close()` resolving must mean the browser is gone and its profile
      // `SingletonLock` released, not merely that a signal was sent. See `browser/shutdown.ts`.
      await browser.shutDown();
    },
  };
}
