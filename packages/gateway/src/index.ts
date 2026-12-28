#!/usr/bin/env bun
import { ROLE_SENTINELS } from "./platform/runtime-layout.ts";

/**
 * The gateway executable has ten roles, selected by argv[2]. A compiled binary ships alone — no
 * bun on PATH, no source tree beside it — so the only program it can spawn is itself.
 *
 * This file stays THIN on purpose. Each role is reached through a dynamic import so that a
 * connector role never evaluates the gateway module graph, which builds loggers and freezes config
 * at import time. `entry-graph.test.ts` enforces that.
 */
const sentinel = process.argv[2];
const roleArgs = process.argv.slice(3);

function failRole(message: string): never {
  process.stderr.write(`nimbus-gateway: ${message}\n`);
  process.exit(2);
}

if (sentinel === ROLE_SENTINELS.sandbox) {
  const { runSandboxWrapper } = await import("./platform/sandbox/sandbox-wrapper.ts");
  await runSandboxWrapper(roleArgs);
} else if (sentinel === ROLE_SENTINELS.handshake) {
  const { runHandshakeRole } = await import("./extensions/handshake/handshake-role.ts");
  await runHandshakeRole(roleArgs);
} else if (sentinel === ROLE_SENTINELS.connector) {
  const { runBundledConnector } = await import("./connectors/run-bundled-connector.ts");
  try {
    await runBundledConnector(roleArgs[0]);
  } catch (err: unknown) {
    failRole(err instanceof Error ? err.message : String(err));
  }
} else if (sentinel === ROLE_SENTINELS.extension) {
  const { runExtensionEntry } = await import("./extensions/run-extension-entry.ts");
  await runExtensionEntry(roleArgs[0]);
} else if (sentinel === ROLE_SENTINELS.eval) {
  const { runEvalRole } = await import("./extensions/eval/eval-role.ts");
  await runEvalRole(roleArgs);
} else if (sentinel === ROLE_SENTINELS.pdf) {
  const { runPdfExtractRole } = await import("./clips/pdf/pdf-extract-role.ts");
  await runPdfExtractRole(roleArgs);
} else if (sentinel === ROLE_SENTINELS.vaultSetup) {
  const { runVaultSetupRole } = await import("./platform/vault-setup-role.ts");
  await runVaultSetupRole(roleArgs);
} else if (sentinel === ROLE_SENTINELS.dbCompact) {
  const { runDbCompactRole } = await import("./platform/db-compact-role.ts");
  const { createPlatformFoldersForCurrentOs } = await import("./platform/paths.ts");
  process.exitCode = await runDbCompactRole(createPlatformFoldersForCurrentOs(), (stream, line) => {
    process[stream].write(`${line}\n`);
  });
} else if (sentinel === ROLE_SENTINELS.consoleHolder) {
  const { runConsoleHolderRole } = await import("./platform/console-holder-role.ts");
  await runConsoleHolderRole();
  // Its stdin is still open when the bound, not the parent, ended the wait.
  process.exit(0);
} else {
  // Before the gateway graph is imported, so before anything can start a child: on Windows a
  // background gateway has no console, and takes one with no window here. Never throws.
  const { ensureWindowlessConsole } = await import("./platform/win32-console.ts");
  await ensureWindowlessConsole();
  const { emergencyGatewayLog } = await import("./platform/gateway-log-file.ts");
  const fatal = (err: unknown, logDir: string | undefined): never => {
    if (logDir !== undefined) emergencyGatewayLog(err, logDir);
    console.error("[gateway] fatal:", err);
    return process.exit(1);
  };
  // The paths, and with them the profile, are resolved once and first: a later failure is then
  // logged to the profile's own log folder.
  const { resolveBootPaths } = await import("./platform/boot-paths.ts");
  const paths = resolveBootPaths(fatal);
  const { main } = await import("./gateway-main.ts");
  try {
    await main(paths);
  } catch (err: unknown) {
    const { explainStartFailure } = await import("./platform/start-failure.ts");
    fatal(explainStartFailure(err, paths), paths.logDir);
  }
}
