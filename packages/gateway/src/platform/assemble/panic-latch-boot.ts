import { bindOutboundPanicLatch } from "../../ipc/lan-client.ts";
import { PanicLatch } from "../../panic/panic-latch.ts";

/**
 * The gateway's one panic latch (`nimbus panic`, steps 1–2). Assembly puts it on `ipcOpts.panicLatch`,
 * where the LAN boot (`federation-boot.ts` → `LanServer`) and the ChatOps boot (`chatops-boot.ts` →
 * `ChatopsService`) read it, and it is bound here to the outbound LAN client, the chokepoint every
 * in-memory holder of the identity keypair goes through. Tripping it therefore refuses a LAN restart,
 * a ChatOps start and every outbound federation session at once. `panic/panic-latch.test.ts` holds
 * this the only production construction.
 */
export function createGatewayPanicLatch(): PanicLatch {
  const latch = new PanicLatch();
  bindOutboundPanicLatch(latch);
  return latch;
}
