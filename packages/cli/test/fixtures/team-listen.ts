/** `nimbus team listen` against the socket in the first argument, and nothing else of this computer. */
import { runTeamWithIo } from "../../src/commands/team.ts";
import { createIpcClient } from "../../src/lib/rpc-timeouts.ts";

const socketPath = process.argv[2] ?? "";

await runTeamWithIo(["listen"], {
  readGatewayState: async () => ({ pid: process.ppid, socketPath }),
  makeClient: createIpcClient,
  exit: (code) => process.exit(code),
});
