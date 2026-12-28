/** The names and addresses the outer view, the socket directory and the generated files agree on. */

/**
 * Where the outer view shows the helper. Fixed, so a helper in `~/.local/bin` or on an AppImage mount
 * resolves without binding that directory. Only this one file under `/run` is bound, never `/run`.
 */
export const HELPER_IN_SANDBOX = "/run/nimbus-sandbox/helper";

export const SOCKET_NAME = "s";

export const LOCALHOST_ADDRESS = "127.0.0.1";
