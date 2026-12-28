/**
 * The browser lane driver — raw CDP over a WebSocket.
 *
 * **This directory is the only place in the repo permitted to open a browser-automation channel**
 * (static rule D26(b)). Confining `performActuation` alone (D26(a)) does not carry invariant I35: a
 * new file could open its own CDP socket and dispatch `Input.dispatchMouseEvent` directly, reaching
 * the host without passing the gate's envelope check, structural classification, consent round-trip
 * or audit append. Same gap D22(d) closes for the agent emitters.
 *
 * What confines the browser this file launches, since it is NOT spawned through `SandboxRunner`
 * (see `CuBrowserLaunchPolicy` in `cu-types.ts` for the three PAL reasons it cannot be):
 *
 *  1. **Chromium's own multi-process sandbox**, intact. `browser-launch.ts`'s
 *     `assertBrowserLaunchPolicy` refuses, BEFORE consent, any argv carrying `--no-sandbox` or its
 *     siblings, so the renderers that parse attacker-controlled markup keep the strongest boundary
 *     available on each platform.
 *  2. **A Nimbus-owned profile directory**, asserted absolute and matched against the single
 *     `--user-data-dir` in the argv. No shared cookies, no shared history, no access to the owner's
 *     real browser profile (spec § 3.5).
 *  3. **The § 3.5.1 CDP request policy**, applied to EVERY request before it is allowed to proceed,
 *     through the ledgering decorator below.
 *  4. **Headless, with downloads denied at the browser level** — nothing this lane does can put a
 *     file on disk or a window on the owner's desktop.
 */

import { wrapLedgeredBrowserContext } from "../../egress/browser-egress.ts";
import type { BrowserLane, OpenBrowserLaneOptions } from "../cu-types.ts";
import { createBrowserLane, trackMainFrameUrl } from "./browser/lane.ts";
import {
  type BrowserLaneRuntime,
  defaultBrowserLaneRuntime,
  openSocket,
  waitForDevToolsUrl,
} from "./browser/launch.ts";
import { cdpRequestContext } from "./browser/request-interception.ts";
import { watchBrowserProcess } from "./browser/shutdown.ts";
import { CdpConnection } from "./cdp-session.ts";

export {
  type BrowserLaneRuntime,
  DEFAULT_LAUNCH_TIMEOUT_MS,
  defaultBrowserLaneRuntime,
} from "./browser/launch.ts";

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

    const currentUrl = trackMainFrameUrl(conn, sessionId);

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

    return createBrowserLane({ activeConn, sessionId, currentUrl, browser });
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
