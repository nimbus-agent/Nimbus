/**
 * The proven local channel end to end: the CLI's real `ProvingIpcClient` against a real gateway
 * process (design `2026-12-02-ipc-secret-channel-design.md` §5). A test may cross the package
 * boundary; it lives in the gateway E2E tree because a real gateway needs the Linux keyring that
 * only the E2E job's D-Bus wrapper provides.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { proofKeyFileName } from "../../../cli/src/lib/ipc-proof/proof-crypto.ts";
import {
  GatewayProofError,
  ProvingIpcClient,
} from "../../../cli/src/lib/ipc-proof/proving-ipc-client-impl.ts";
import { startRealGateway, TEST_TIMEOUT_MS } from "./_fixtures/real-gateway-client.ts";

describe("proven local channel over a real gateway", () => {
  test(
    "a secret method succeeds after the proof; without the key file it is refused and a plain call still works",
    async () => {
      const gw = await startRealGateway("ipcproof");
      const keyPath = join(gw.dataDir, proofKeyFileName(gw.socketPath, process.platform));
      const a = new ProvingIpcClient(gw.socketPath, { keyPath });
      const b = new ProvingIpcClient(gw.socketPath, { keyPath });
      try {
        expect(existsSync(keyPath)).toBe(true);
        await a.connect();
        // `vault.get` is secret-carrying (its result): it runs only after the handshake.
        expect(await a.call("vault.get", { key: "e2e.absent" })).toBeNull();

        // A gateway started by an older Nimbus has no key file: the CLI refuses to send.
        rmSync(keyPath);
        await b.connect();
        let caught: unknown;
        try {
          await b.call("vault.get", { key: "e2e.absent" });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(GatewayProofError);
        expect((caught as GatewayProofError).kind).toBe("key-missing");
        // …while a method that carries no secret still works (so `nimbus status` does).
        expect(await b.call("gateway.ping", {})).toBeDefined();
      } finally {
        await a.disconnect();
        await b.disconnect();
        await gw.stop();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
