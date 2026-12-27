import { rethrowAsNotConfigured } from "../lib/feature-not-configured.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { getCliPlatformPaths } from "../paths.ts";

export type ScimCommand =
  | { kind: "status" }
  | { kind: "setToken"; token: string }
  | { kind: "listUsers" }
  | { kind: "deprovision"; email: string };

/** Minimal client surface used by the SCIM dispatcher — satisfied by IPCClient. */
export interface ScimIpc {
  call<T>(method: string, params?: unknown): Promise<T>;
  disconnect(): Promise<void>;
}

export function parseScimArgs(argv: string[]): ScimCommand {
  const [sub, ...rest] = argv;
  switch (sub) {
    case undefined:
    case "status":
      return { kind: "status" };
    case "set-token": {
      const token = rest[0];
      if (!token) throw new Error("Usage: nimbus scim set-token <token>");
      return { kind: "setToken", token };
    }
    case "list-users":
      return { kind: "listUsers" };
    case "deprovision": {
      const email = rest[0];
      if (!email) throw new Error("Usage: nimbus scim deprovision <email>");
      return { kind: "deprovision", email };
    }
    default:
      throw new Error(
        `Unknown subcommand: ${sub}\nUsage: nimbus scim [status|set-token|list-users|deprovision]`,
      );
  }
}

export async function runScimCommand(client: ScimIpc, cmd: ScimCommand): Promise<void> {
  switch (cmd.kind) {
    case "status": {
      const r = await client.call<unknown>("scim.status", {});
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "setToken":
      await client.call("scim.setToken", { token: cmd.token });
      process.stdout.write("SCIM bearer token stored.\n");
      break;
    case "listUsers": {
      const r = await client.call<unknown>("scim.listUsers", {});
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "deprovision":
      await client.call("scim.deprovision", { email: cmd.email });
      process.stdout.write(`Deprovisioned ${cmd.email}\n`);
      break;
  }
}

/** Injectable seams for `runScim` so the orchestration is testable without a live gateway. */
export interface ScimRunDeps {
  readState?: () => Promise<{ socketPath: string } | undefined>;
  connect?: (socketPath: string) => Promise<ScimIpc>;
}

export async function runScim(argv: string[], deps: ScimRunDeps = {}): Promise<void> {
  let cmd: ScimCommand;
  try {
    cmd = parseScimArgs(argv);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
  const paths = getCliPlatformPaths();
  const readState =
    deps.readState ??
    (async (): Promise<{ socketPath: string } | undefined> => {
      const s = await readGatewayState(paths);
      return s === undefined ? undefined : { socketPath: s.socketPath };
    });
  const state = await readState();
  if (state === undefined) {
    process.stderr.write(`${gatewayNotRunningMessage(paths.demo === true)}\n`);
    process.exit(1);
  }
  const connect =
    deps.connect ??
    (async (socketPath: string): Promise<ScimIpc> => {
      const c = new ProvingIpcClient(socketPath);
      await c.connect();
      return c;
    });
  const client = await connect(state.socketPath);
  try {
    await runScimCommand(client, cmd);
  } catch (e) {
    rethrowAsNotConfigured(e, { namespace: "scim", feature: "scim", section: "scim" });
  } finally {
    await client.disconnect().catch(() => {});
  }
}
