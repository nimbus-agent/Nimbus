import { wrapLedgeredBrowserContext } from "../../egress/browser-egress.ts";
import type { BrowserLane, OpenBrowserLaneOptions } from "../cu-types.ts";
import {
  type BrowserLaneRuntime,
  defaultBrowserLaneRuntime,
  openSocket,
  waitForDevToolsUrl,
} from "./browser/launch.ts";
import { cdpRequestContext } from "./browser/request-interception.ts";
import { watchBrowserProcess } from "./browser/shutdown.ts";
import {
  decodeObservation,
  normalizeObservedOrigin,
  observeExpression,
} from "./browser-observe.ts";
import { CdpConnection, type CdpEvent } from "./cdp-session.ts";

export {
  type BrowserLaneRuntime,
  DEFAULT_LAUNCH_TIMEOUT_MS,
  defaultBrowserLaneRuntime,
} from "./browser/launch.ts";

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

/**
 * Launch a sandboxed browser and return the lane the gate drives.
 *
 * Called by `cu-gate.ts` ONLY after the owner has approved the session envelope, via the injected
 * `CuGateDeps.openLane` seam. `opts.launch` is the very object
 * `browser-launch.ts`'s `assertBrowserLaunchPolicy` cleared before that prompt, and its `argv` is
 * spawned VERBATIM — nothing is appended here — which is what makes the pre-consent assertion a
 * statement about the process that actually starts.
 */
export async function openBrowserLane(
  opts: OpenBrowserLaneOptions,
  runtime: BrowserLaneRuntime = defaultBrowserLaneRuntime,
): Promise<BrowserLane> {
  runtime.ensureProfileDir(opts.launch.profileDir);

  const child = runtime.spawnBrowser(opts.executablePath, opts.launch.argv);
  const browser = watchBrowserProcess(child);
  let conn: CdpConnection | undefined;

  try {
    const wsUrl = await waitForDevToolsUrl(child, runtime.launchTimeoutMs);
    const socket = await openSocket(runtime, wsUrl, runtime.launchTimeoutMs);
    conn = new CdpConnection(socket);

    // A dedicated page target, never the one Chromium happens to have open: `--disable-extensions`
    // does not stop component extensions with background pages, and one showed up as a live target
    // during bring-up. Attaching to "whatever is first" would sometimes attach to that instead.
    const created = await conn.send("Target.createTarget", { url: "about:blank" });
    const targetId = created["targetId"];
    if (typeof targetId !== "string") {
      throw new TypeError("browser did not return a target id for the lane's page");
    }
    const attached = await conn.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = attached["sessionId"];
    if (typeof sessionId !== "string") {
      throw new TypeError("browser did not return a CDP session id for the lane's page");
    }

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

    await conn.send("Page.enable", {}, sessionId);
    await conn.send("Runtime.enable", {}, sessionId);
    await conn.send("DOM.enable", {}, sessionId);
    // Downloads are denied at the BROWSER level, not merely unimplemented in `performActuation`.
    // Spec § 7's "nothing this lane does puts a file on disk" must not rest on the gate refusing a
    // `download` action kind: a page can start a download on its own, with no action at all.
    await conn.send("Browser.setDownloadBehavior", { behavior: "deny" });

    const activeConn = conn;
    const cdpContext = cdpRequestContext(activeConn, sessionId);

    // THE `browser` EGRESS CLASS'S PRODUCTION CALLER (I29). Every request the lane makes is routed
    // through the ledgering decorator BEFORE it is allowed to proceed, and an append failure aborts
    // it — so a zero-row window means no request was made, never that one was made unrecorded.
    // `THIS_BINARY_COVERAGE.browser` is raised to `"per-run"` in the same commit as this line, per
    // `egress-coverage.ts`'s own rule.
    const ledgered = wrapLedgeredBrowserContext(cdpContext, {
      db: opts.db,
      sessionId: opts.sessionId,
      target: opts.target,
      now: () => Date.now(),
    });
    // The decorator REPLACES the routed handler — its gate-then-continue/abort logic IS the whole
    // handler, and the argument passed here is invoked only for requests it has already decided to
    // allow and already ledgered. The driver deliberately has no routing logic of its own.
    await ledgered.route("*", async () => {});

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

    const lane: BrowserLane = {
      observe: async (selector) => {
        const res = await evaluate(observeExpression(selector));
        return decodeObservation(rawValue(res));
      },

      currentOrigin: () => {
        try {
          return normalizeObservedOrigin(new URL(currentUrl).origin);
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
      // (spec § 7): `Page.captureScreenshot` returns base64 in the protocol response, and this file
      // deliberately contains no filesystem write of any kind for it — the enforcement test scans
      // this whole file for every persisting API this repo uses.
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

    return lane;
  } catch (e) {
    // The browser process may already be running even though the lane never became usable. Nothing
    // else holds a reference to it at this point, so leaving it would leak a headless browser with
    // a live CDP endpoint and a lock on the profile directory — making every LATER session fail
    // with an error about the profile rather than about this failure.
    conn?.close();
    // AWAITED here too: a failed launch must release the profile `SingletonLock` before this
    // rejects, or the very next `openSession` — which an owner is likely to attempt immediately,
    // having just been told the browser failed to start — races the dying process and fails the
    // same way, with an error naming a lock rather than the original cause.
    await browser.shutDown();
    throw e;
  }
}
