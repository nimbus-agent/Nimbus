import type { IPCClient } from "../../ipc-client/index.ts";
import type { WithGatewayIpcOptions } from "../../lib/with-gateway-ipc.ts";
import { runGuard } from "../guard.ts";
import { fakeGuardGateway } from "./guard-git.test-helpers.ts";

/**
 * The `nimbus` the hook end-to-end test puts first on PATH: `bun <this file> guard check-staged` runs the real
 * `nimbus guard` command, with only the gateway faked (a line holding the fixture email matches; no
 * allowance). Run as a script only.
 */
if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== "guard") {
    process.stderr.write(`fake nimbus: only guard is faked (got ${String(cmd)})\n`);
    process.exit(2);
  }
  const gw = fakeGuardGateway();
  await runGuard(rest, {
    withIpc: <T>(fn: (c: IPCClient) => Promise<T>, _opts: WithGatewayIpcOptions) => fn(gw.client),
  });
}
