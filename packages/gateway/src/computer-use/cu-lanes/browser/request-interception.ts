import type { LedgerableContext, LedgerableRoute } from "../../../egress/browser-egress.ts";
import type { CdpConnection, CdpEvent } from "../cdp-session.ts";

/** CDP's `Fetch` domain, shaped as the context the browser egress appender routes through. */

export function cdpRequestContext(activeConn: CdpConnection, sessionId: string): LedgerableContext {
  /**
   * The driver-side `LedgerableContext`: CDP's `Fetch` domain in the shape Task 8's appender
   * expects. `Fetch.requestPaused` → one `LedgerableRoute`; `continue()`/`abort()` →
   * `Fetch.continueRequest`/`Fetch.failRequest`.
   *
   * `resourceType()` returns the RAW CDP string (`"Document"`, `"XHR"`, …), NOT a value
   * pre-mapped into `CuResourceType`. That is deliberate: the guard belongs at the appender's
   * boundary (`browser-egress.ts`, via `toCuResourceType`), where an unrecognised protocol value
   * fails closed into the gated branch and the raw string is preserved for the ledger row. A
   * driver that mapped first would hand the appender a value that always looked recognised.
   */
  return {
    route: async (_pattern, handler) => {
      activeConn.on((e: CdpEvent) => {
        if (e.method !== "Fetch.requestPaused" || e.sessionId !== sessionId) return;
        const requestId = e.params["requestId"];
        const request = e.params["request"];
        if (typeof requestId !== "string" || typeof request !== "object" || request === null) {
          return;
        }
        const url = (request as Record<string, unknown>)["url"];
        const resourceType = e.params["resourceType"];
        const route: LedgerableRoute = {
          request: () => ({
            url: () => (typeof url === "string" ? url : ""),
            resourceType: () => (typeof resourceType === "string" ? resourceType : "Other"),
          }),
          // `LedgerableRoute` requires a Promise, but nothing here is awaited: `sendAndForget`
          // is fire-and-forget by design (see its doc) and cannot throw — it returns early on a
          // closed transport and swallows a failed send — so a settled Promise is the whole
          // contract, with no rejection for an `async` wrapper to have preserved.
          continue: () => {
            activeConn.sendAndForget("Fetch.continueRequest", { requestId }, sessionId);
            return Promise.resolve();
          },
          abort: () => {
            activeConn.sendAndForget(
              "Fetch.failRequest",
              { requestId, errorReason: "BlockedByClient" },
              sessionId,
            );
            return Promise.resolve();
          },
        };
        void handler(route).catch(() => {
          // The ONLY way here is the appender throwing `EgressAppendFailedError` — its verdict
          // logic cannot otherwise reject. Fail closed in both dimensions: this request never
          // proceeds, AND the transport is torn down so no LATER request can proceed unrecorded
          // either. `isAlive()` then reports false and the gate terminates the session on its
          // next action rather than letting it run on with a ledger that cannot record it.
          activeConn.sendAndForget(
            "Fetch.failRequest",
            { requestId, errorReason: "BlockedByClient" },
            sessionId,
          );
          activeConn.close();
        });
      });
      await activeConn.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
    },
  };
}
