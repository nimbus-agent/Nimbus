import { join } from "node:path";
import { PortInUseError } from "./port-in-use.ts";

/** SQLite's own words for a file it cannot read as a database, or can read only in part. */
const DAMAGED = /file is not a database|database disk image is malformed/;

/**
 * What a failed start is reported as. Three causes have a plain sentence instead of a stack: the index
 * database is damaged, a port is taken, and a gateway of this profile already runs, so its socket
 * cannot be bound.
 * Everything else is returned as it came.
 */
export function explainStartFailure(
  err: unknown,
  { socketPath, dataDir }: { readonly socketPath: string; readonly dataDir: string },
): unknown {
  if (!(err instanceof Error)) return err;
  if (err instanceof PortInUseError) return err.message;
  const damaged = DAMAGED.exec(err.message);
  if (damaged !== null) {
    return [
      `The index database ${join(dataDir, "nimbus.db")} is damaged (${damaged[0]}).`,
      `Restore a copy with "nimbus db restore <file> --yes": snapshots are in ${join(dataDir, "snapshots")}, copies made before an upgrade in ${join(dataDir, "backups")}.`,
    ].join(" ");
  }
  if (!("code" in err) || err.code !== "EADDRINUSE") return err;
  // The HTTP and LAN listeners fail with the same code; only the gateway's own socket means this.
  const address = "address" in err ? err.address : undefined;
  if (address !== socketPath && !err.message.includes(socketPath)) return err;
  return `Another Nimbus gateway is already running for this profile (${socketPath}). See it with "nimbus status", or stop it with "nimbus stop".`;
}
