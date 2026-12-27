/** The real terminal and gateway effects the owner-only panic and revoke-peer commands both use. */

import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { getCliPlatformPaths } from "../paths.ts";

export function ownerCommandIo() {
  const paths = getCliPlatformPaths();
  return {
    isTty: process.stdin.isTTY === true && process.stdout.isTTY === true,
    out: (s: string): void => {
      process.stdout.write(s);
    },
    err: (s: string): void => {
      process.stderr.write(s);
    },
    setExitCode: (code: number): void => {
      process.exitCode = code;
    },
    readState: () => readGatewayState(paths),
    makeClient: (socketPath: string) => new ProvingIpcClient(socketPath),
    demo: paths.demo === true,
  };
}
