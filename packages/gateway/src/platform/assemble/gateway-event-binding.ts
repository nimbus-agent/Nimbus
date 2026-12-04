import type { Database } from "bun:sqlite";
import { bindEgressFeed, type EgressFeedOptions } from "../../egress/egress-feed.ts";
import { emitGatewayEvent, setGatewayEventBroadcast } from "../../ipc/gateway-events.ts";
import type { IPCServer } from "../../ipc/types.ts";

/**
 * Bind the gateway's operational event streams to the live IPC broadcast, once `createIpcServer`
 * exists. Returns the egress feed's unbind, for the gateway's stop list.
 *
 * `feedOpts` is the egress feed's timer seam, for tests; boot passes nothing.
 */
export function bindGatewayEventStreams(
  ipc: Pick<IPCServer, "broadcast">,
  db: Database,
  feedOpts?: EgressFeedOptions,
): () => void {
  // Same seam, same reason: the emitters are constructed during assemble, which runs before
  // `createIpcServer(...)` exists. Until this line runs, every operational emit is dropped
  // harmlessly — which is also what makes unit tests that never bind safe.
  setGatewayEventBroadcast((method, params) => ipc.broadcast(method, params));
  // The egress head tick (I29, Phase 8.5): head id and count ONLY, to every local connection.
  return bindEgressFeed(db, (t) => emitGatewayEvent("egress.appended", { ...t }), feedOpts);
}
