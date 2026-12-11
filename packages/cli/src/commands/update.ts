import { channelUpgradeHint, type DistributionChannel } from "@nimbus-dev/sdk";
import type { IPCClient } from "../ipc-client/index.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { GatewayNotRunningError, withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import {
  currentInstallShape,
  type InstallShape,
  isScriptInstall,
  readMsiInstalledMarker,
  scriptInstallDir,
} from "../update/install-shape.ts";
import { resolveUpdateChannel } from "./update-channel.ts";
import { runScriptUpdateCommand } from "./update-script.ts";

export type { InstallShape } from "../update/install-shape.ts";

export type UpdateArgs = { mode: "check" | "apply"; yes: boolean };

export type UpdateCheckResult = {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  notes?: string;
};

export function parseUpdateArgs(argv: string[]): UpdateArgs {
  let mode: UpdateArgs["mode"] = "apply";
  let yes = false;
  for (const arg of argv) {
    switch (arg) {
      case "--check":
        mode = "check";
        break;
      case "--yes":
      case "-y":
        yes = true;
        break;
      default:
        throw new Error(`unknown flag: ${arg}`);
    }
  }
  return { mode, yes };
}

export async function runUpdateCheck(client: IPCClient): Promise<void> {
  const result = await client.call<UpdateCheckResult>("updater.checkNow", {});
  console.log(`current: ${result.currentVersion}`);
  console.log(`latest:  ${result.latestVersion}`);
  if (result.notes) {
    console.log(`notes:   ${result.notes}`);
  }
  process.exitCode = result.updateAvailable ? 1 : 0;
}

/** The gateway refuses `updater.applyUpdate` with this code when it has no installer to run. */
const INSTALL_UNSUPPORTED_CODE = "ERR_UPDATER_INSTALL_UNSUPPORTED";

const HELPER_NOTE =
  "Replacing only the gateway binary leaves out files that ship beside it, such as the Linux sandbox helper.";

/** Install locations a package manager owns: overwriting files there fights the manager. */
const PACKAGE_MANAGERS: readonly { pattern: RegExp; name: string; command: string }[] = [
  {
    pattern: /^\/usr\/lib\/nimbus(\/|$)/,
    name: "apt or dnf",
    command: "`apt upgrade nimbus` or `dnf upgrade nimbus`",
  },
  { pattern: /\/Cellar\/nimbus(\/|$)/i, name: "Homebrew", command: "`brew upgrade nimbus`" },
  { pattern: /\/scoop\/apps\/nimbus(\/|$)/i, name: "Scoop", command: "`scoop update nimbus`" },
  // The Nix flake (Phase 9 slice 7c-2) installs into the read-only store.
  { pattern: /^\/nix\/store\//, name: "Nix", command: "`nix profile upgrade nimbus`" },
];

/**
 * What to do instead. Each shape gets its own line, because the installer's answer is wrong for two
 * of them: it always installs into its own directory, so for an AppImage or a copy kept anywhere else
 * it adds a second install and leaves this one on the old version.
 */
export function manualUpdateLine(shape: InstallShape): string {
  const check = "Run `nimbus update --check` to see the latest version.";
  const stop = "run `nimbus stop`";
  if (shape.appImage !== undefined && shape.appImage !== "") {
    return `${check} Then ${stop}, download the new .AppImage from the releases page, and use it in place of ${shape.appImage}.`;
  }
  const windows = shape.platform === "win32";
  const separator = windows ? "\\" : "/";
  const installer = windows ? "install.ps1" : "install.sh";
  const installerDir =
    scriptInstallDir(shape) ??
    (windows ? String.raw`%LOCALAPPDATA%\Programs\Nimbus\bin` : "~/.local/bin");
  const here = shape.execPath.slice(0, shape.execPath.lastIndexOf(separator));
  if (isScriptInstall(shape)) {
    const refusal = windows
      ? `${stop} first (a running gateway keeps its files open) and re-run ${installer} from the new release.`
      : `${stop} and re-run ${installer} from the new release, which refuses while a gateway is running.`;
    return `${check} Then ${refusal} ${HELPER_NOTE}`;
  }
  const manager = PACKAGE_MANAGERS.find((m) => m.pattern.test(here.replaceAll("\\", "/")));
  if (manager !== undefined) {
    return `${check} This copy is in ${here}, which ${manager.name} owns, so ${stop} and update it with ${manager.command} instead of overwriting its files.`;
  }
  return `${check} This copy is in ${here}, and ${installer} would add a second copy in ${installerDir}, so ${stop} and replace every file here from the new release's archive. ${HELPER_NOTE}`;
}

/**
 * Success is printed ONLY when the gateway call returned — which it does only after an installer
 * actually ran. No per-OS installer ships yet, so today every apply is refused with
 * `ERR_UPDATER_INSTALL_UNSUPPORTED`; that refusal is printed plainly with a non-zero exit rather
 * than surfacing as a raw RPC error. Nothing here promises a restart: the gateway does not restart
 * itself.
 */
export async function runUpdateApply(
  client: IPCClient,
  shape: InstallShape = currentInstallShape(),
): Promise<void> {
  try {
    await client.call<unknown>("updater.applyUpdate", {});
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes(INSTALL_UNSUPPORTED_CODE)) {
      console.error(
        "This gateway cannot install updates on this platform yet — nothing was downloaded or installed.",
      );
      console.error(manualUpdateLine(shape));
      process.exitCode = 1;
      return;
    }
    throw err;
  }
  console.log("Update installed.");
}

/**
 * Phase 9 slice 4c-1: in a desktop install the app updates everything, gateway and CLI included, so
 * `nimbus update` asks the running app to check now. The gateway passes the request on to each
 * connected app (`updater.requestDesktopCheck`); it never starts one, and neither does this.
 * Whatever happens, the command has already said where updates come from, so it exits 0.
 */
export async function askDesktopAppToCheck(): Promise<void> {
  const open = "Open the Nimbus app to check for updates (Settings → Updates).";
  let delivered: number;
  try {
    const reply = await withGatewayIpc((c) =>
      c.call<{ delivered?: unknown }>("updater.requestDesktopCheck", {}),
    );
    delivered = typeof reply.delivered === "number" ? reply.delivered : 0;
  } catch (err) {
    // No gateway means no app: the app is what runs the gateway in a desktop install.
    if (err instanceof GatewayNotRunningError) {
      console.log(`The Nimbus app is not running. ${open}`);
      return;
    }
    // A gateway older than this request refuses it; the app's own check still works.
    console.log(open);
    return;
  }
  if (delivered > 0) {
    console.log(
      "Asked the Nimbus app to check now. A newer release shows in its tray menu and in Settings → Updates.",
    );
  } else {
    console.log(`The Nimbus app is not connected to the gateway. ${open}`);
  }
}

export interface RunUpdateOptions {
  channel?: DistributionChannel | null;
  shape?: InstallShape;
  msiInstalled?: () => boolean;
}

export async function runUpdate(argv: string[], opts: RunUpdateOptions = {}): Promise<void> {
  // Validate flags first (pure, no IPC) so an unknown flag still errors even on a
  // package-managed install. The channel short-circuit below stays before any
  // withGatewayIpc() call, so the managed path still opens no IPC connection.
  const args = parseUpdateArgs(argv);

  const channel = opts.channel === undefined ? resolveUpdateChannel() : opts.channel;
  if (channel !== null) {
    console.log(channelUpgradeHint(channel));
    if (channel === "desktop") await askDesktopAppToCheck();
    process.exitCode = 0;
    return;
  }

  if (args.mode === "check") {
    await withGatewayIpc(async (c) => {
      await runUpdateCheck(c);
    });
    return;
  }

  // Phase 9 slice 7b: the install script's own directory updates through the release's install
  // script, never through the gateway, unless the Windows MSI (same directory) is the install.
  const shape = opts.shape ?? currentInstallShape();
  if (isScriptInstall(shape)) {
    if ((opts.msiInstalled ?? (() => readMsiInstalledMarker(shape.platform)))()) {
      console.log(channelUpgradeHint("msi"));
      process.exitCode = 0;
      return;
    }
    process.exitCode = await runScriptUpdateCommand(shape, args.yes, readLine);
    return;
  }

  if (!args.yes) {
    console.log("Check for updates?");
    const checkResult = await withGatewayIpc((c) =>
      c.call<UpdateCheckResult>("updater.checkNow", {}),
    );
    console.log(`current: ${checkResult.currentVersion}`);
    console.log(`latest:  ${checkResult.latestVersion}`);

    if (!checkResult.updateAvailable) {
      console.log("No update available.");
      return;
    }

    if (checkResult.notes) {
      console.log(`Release notes: ${checkResult.notes}`);
    }

    process.stdout.write("Apply update now? [y/N] ");
    const answer = await readLine();
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("Aborted.");
      return;
    }
  }

  // `updater.applyUpdate` downloads, verifies the signature and installs before it
  // returns — the Tauri bridge already exempts it from its own 30s bound via
  // NO_TIMEOUT_METHODS; the CLI was still applying one.
  await withGatewayIpc(
    async (c) => {
      await runUpdateApply(c);
    },
    undefined,
    { requestTimeoutMs: BATCH_RPC_TIMEOUT_MS },
  );
}

async function readLine(): Promise<string> {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      resolve("");
      return;
    }
    const chunk = process.stdin.read();
    if (chunk === null) {
      process.stdin.once("data", (data) => {
        resolve((data as Buffer).toString("utf8"));
      });
    } else {
      resolve(chunk.toString("utf8"));
    }
  });
}
