/** A prompt's parameters as the record that the IPC server sends; anything but an object is an empty one. */
export function asBroadcastParams(params: unknown): Record<string, unknown> {
  return typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
}
