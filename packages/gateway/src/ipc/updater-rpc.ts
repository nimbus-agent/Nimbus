import {
  ManifestFetchError,
  type Updater,
  UpdaterInstallUnsupportedError,
} from "../updater/updater.ts";

/** Server-error-range code for "this gateway cannot install updates" (distinct from -32603). */
export const UPDATER_INSTALL_UNSUPPORTED_RPC_CODE = -32000;

export class UpdaterRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "UpdaterRpcError";
    this.rpcCode = rpcCode;
  }
}

export interface UpdaterRpcContext {
  updater: Updater | undefined;
  /** Why there is no updater, when the boot wiring recorded one. */
  unavailableReason?: string | undefined;
  /**
   * Sends {@link DESKTOP_CHECK_REQUESTED_NOTIFICATION} to every connected desktop app (kind `ui`)
   * and returns how many got it.
   */
  requestDesktopCheck?: () => number;
}

/**
 * Phase 9 slice 4c-1: what the desktop app receives when `nimbus update` runs in a desktop install.
 * The app's own updater checks the release (`desktop_update_run.rs`); the gateway updates nothing.
 */
export const DESKTOP_CHECK_REQUESTED_NOTIFICATION = "updater.desktopCheckRequested";

/** `updater.checkNow`: an unreachable manifest becomes `ERR_UPDATER_MANIFEST_UNREACHABLE`. */
async function checkNow(updater: Updater): Promise<unknown> {
  try {
    return await updater.checkNow();
  } catch (err) {
    if (err instanceof ManifestFetchError) {
      throw new UpdaterRpcError(-32603, `ERR_UPDATER_MANIFEST_UNREACHABLE: ${err.message}`);
    }
    throw err;
  }
}

/** `updater.applyUpdate`: maps the unsupported-install refusal, then signature/hash failures. */
async function applyUpdate(updater: Updater): Promise<{ jobId: string }> {
  try {
    await updater.applyUpdate();
    return { jobId: Date.now().toString(36) };
  } catch (err) {
    // Checked BEFORE the message regex: the refusal is a typed error, and its wording must
    // never be able to land it in the signature arm.
    if (err instanceof UpdaterInstallUnsupportedError) {
      throw new UpdaterRpcError(UPDATER_INSTALL_UNSUPPORTED_RPC_CODE, err.message);
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/signature|hash/i.test(message)) {
      throw new UpdaterRpcError(-32603, `ERR_UPDATER_SIGNATURE_INVALID: ${message}`);
    }
    throw err;
  }
}

export async function dispatchUpdaterRpc(
  method: string,
  _params: unknown,
  ctx: UpdaterRpcContext,
): Promise<unknown> {
  // Before the updater check: in a desktop install the gateway has no updater by design, and this
  // is how its CLI reaches the one that updates it. Nothing here downloads or installs.
  if (method === "updater.requestDesktopCheck") {
    return { delivered: ctx.requestDesktopCheck?.() ?? 0 };
  }
  if (!ctx.updater) {
    throw new UpdaterRpcError(
      -32602,
      `ERR_UPDATER_NOT_CONFIGURED: ${ctx.unavailableReason ?? "updater service not initialised"}`,
    );
  }
  switch (method) {
    case "updater.getStatus":
      return ctx.updater.getStatus();
    case "updater.checkNow":
      return checkNow(ctx.updater);
    case "updater.applyUpdate":
      return applyUpdate(ctx.updater);
    case "updater.rollback":
      return { ok: true };
    default:
      throw new UpdaterRpcError(-32601, `ERR_UPDATER_UNKNOWN_METHOD: ${method}`);
  }
}
