import { ensureGatewayDirs, isProcessAlive, readGatewayState } from "../lib/gateway-process.ts";
import { spawnGateway } from "../lib/spawn-gateway.ts";
import { statusSpinner } from "../lib/status-spinner.ts";
import { readUnlockPassphrase } from "../lib/vault-unlock.ts";
import { getCliPlatformPaths } from "../paths.ts";
import { awaitSpawnedGateway } from "./start.ts";

export function takeFlag(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0 || i + 1 >= args.length) {
    return undefined;
  }
  return args[i + 1];
}

export type ServeArgs = { kind: "help" } | { kind: "serve"; port: number };

export function parseServeArgs(args: string[], envHttpPort?: string): ServeArgs {
  if (args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    return { kind: "help" };
  }
  const portRaw = takeFlag(args, "--port") ?? envHttpPort?.trim() ?? "7474";
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65_535) {
    throw new Error(`Invalid port: ${portRaw}`);
  }
  return { kind: "serve", port };
}

export async function runServe(
  args: string[],
  awaitReady: typeof awaitSpawnedGateway = awaitSpawnedGateway,
): Promise<void> {
  const parsed = parseServeArgs(args, process.env["NIMBUS_HTTP_PORT"]);
  if (parsed.kind === "help") {
    console.log(`nimbus serve — start Gateway with local read-only HTTP API

Usage:
  nimbus serve [--port 7474]

The HTTP server binds 127.0.0.1 only. Set a different port with --port or NIMBUS_HTTP_PORT before start.
`);
    return;
  }
  const port = parsed.port;

  const paths = getCliPlatformPaths();
  if (paths.demo === true) {
    throw new Error(
      "The demo root has no HTTP API — `nimbus --demo serve` would start a demo gateway that " +
        "ignores --port/NIMBUS_HTTP_PORT and then print an HTTP origin nothing serves (or, if " +
        "one happens to be listening, the REAL gateway's). Use `nimbus --demo start` instead.",
    );
  }
  await ensureGatewayDirs(paths);

  const existing = await readGatewayState(paths);
  if (existing !== undefined && isProcessAlive(existing.pid)) {
    throw new Error(
      "Gateway is already running. Stop it first (nimbus stop), or set NIMBUS_HTTP_PORT and start again.",
    );
  }

  const passphrase = await readUnlockPassphrase(paths);
  const s = statusSpinner();
  s.start("Starting Gateway with HTTP sidecar");
  try {
    const spawned = await spawnGateway(paths, {
      extraEnv: { NIMBUS_HTTP_PORT: String(port) },
      passphrase,
    });
    const outcome = await awaitReady(paths, spawned, s);
    if (outcome === "another") {
      console.error(
        "That gateway may not serve the HTTP API. Run `nimbus stop`, then `nimbus serve` again.",
      );
      process.exitCode = 1;
    }
    if (outcome !== "ready") return;
    s.stop(`Gateway started (pid ${String(spawned.pid)})`);
    console.log(`HTTP:   http://127.0.0.1:${String(port)}/v1/health`);
    console.log(
      "        /v1/items, /v1/people and /v1/audit need a client token with the `data` scope",
    );
    console.log("        (nimbus clip pair --label <name> --scopes data)");
    console.log(`Socket: ${paths.socketPath}`);
    console.log(`Log:    ${spawned.logPath}`);
  } catch (e) {
    s.stop("Could not start Gateway");
    const msg = e instanceof Error ? e.message : String(e);
    console.error(msg);
    process.exitCode = 1;
  }
}
