/**
 * What a failed start is reported as. The usual cause has a plain sentence instead of a stack: a
 * gateway of this profile already runs, so its socket cannot be bound. Everything else is returned
 * as it came.
 */
export function explainStartFailure(err: unknown, socketPath: string): unknown {
  if (!(err instanceof Error) || !("code" in err) || err.code !== "EADDRINUSE") return err;
  // The HTTP and LAN listeners fail with the same code; only the gateway's own socket means this.
  const address = "address" in err ? err.address : undefined;
  if (address !== socketPath && !err.message.includes(socketPath)) return err;
  return `Another Nimbus gateway is already running for this profile (${socketPath}). See it with "nimbus status", or stop it with "nimbus stop".`;
}
