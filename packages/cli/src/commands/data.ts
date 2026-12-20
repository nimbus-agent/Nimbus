import { resolve } from "node:path";
import type { IPCClient } from "../ipc-client/index.ts";
import { assertDestructiveDeleteAllowed, parseScriptConsentSource } from "../lib/data-helpers.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { stripControlChars } from "../lib/strip-control-chars.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";

export { assertDestructiveDeleteAllowed, parseScriptConsentSource } from "../lib/data-helpers.ts";

export async function runData(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "export":
      return runDataExportCli(rest);
    case "import":
      return runDataImportCli(rest);
    case "delete":
      return runDataDeleteCli(rest);
    default:
      throw new Error("Usage: nimbus data <export|import|delete> ...");
  }
}

interface WithClientOptions {
  readonly yes: boolean;
  readonly scriptConsentSource?: string;
}

/**
 * Every caller here issues a HITL-gated bundle export/import that the Gateway awaits end
 * to end, and whose consent prompt is answered from inside the pending call — so the batch
 * budget and the consent handler apply to the whole helper rather than per call site.
 */
async function withClient<T>(
  opts: WithClientOptions,
  fn: (c: IPCClient) => Promise<T>,
): Promise<T> {
  return withGatewayIpc(fn, undefined, {
    consent: {
      kind: "flags",
      yes: opts.yes,
      ...(opts.scriptConsentSource === undefined
        ? {}
        : { scriptConsentSource: opts.scriptConsentSource }),
    },
    requestTimeoutMs: BATCH_RPC_TIMEOUT_MS,
  });
}

async function runDataExportCli(args: string[]): Promise<void> {
  const outIdx = args.indexOf("--output");
  const noIndex = args.includes("--no-index");
  const passIdx = args.indexOf("--passphrase");
  const yes = args.includes("--yes");
  const scriptConsentSource = parseScriptConsentSource(args);
  if (outIdx < 0 || passIdx < 0) {
    throw new Error(
      "Usage: nimbus data export --output <path.tar.gz> --passphrase <pw> [--no-index] [--yes]",
    );
  }
  // Resolved HERE: the gateway runs in its own folder, so a relative path landed there (the
  // v12.7.3 smoke pass found `%USERPROFILE%\Documents\…` from PowerShell written inside the app's
  // working folder). The gateway now refuses a relative path.
  const rawOutput = args[outIdx + 1];
  const output = rawOutput === undefined ? undefined : resolve(rawOutput);
  const passphrase = args[passIdx + 1];
  await withClient(
    { yes, ...(scriptConsentSource === undefined ? {} : { scriptConsentSource }) },
    async (client) => {
      const result = await client.call<DataExportResultLike>("data.export", {
        output,
        passphrase,
        includeIndex: !noIndex,
      });
      printDataExportResult(result);
    },
  );
}

/** The `data.export` result fields the CLI prints. */
export interface DataExportResultLike {
  outputPath: string;
  recoverySeed: string;
  recoverySeedGenerated: boolean;
  /** Key names the gateway left out because this build cannot read them (absent on older gateways). */
  skippedUnreadable?: string[];
}

/**
 * The export outcome. M7 (macOS Vault recovery) goes to stderr after the `[ok]` line, so a script
 * reading stdout is unaffected; key names only, never a value.
 */
export function printDataExportResult(result: DataExportResultLike): void {
  console.log(`[ok] wrote bundle to ${result.outputPath}`);
  const skipped = Array.isArray(result.skippedUnreadable)
    ? result.skippedUnreadable.filter((k): k is string => typeof k === "string")
    : [];
  if (skipped.length > 0) {
    console.error(
      `warning: ${String(skipped.length)} secret(s) were left out of this export because this build cannot read them: ${skipped.map(stripControlChars).join(", ")}.`,
    );
    console.error("Run nimbus doctor for the command that replaces each one, then export again.");
  }
  if (result.recoverySeedGenerated) {
    console.log("");
    console.log("Recovery seed (store offline — shown only once):");
    console.log(`  ${result.recoverySeed}`);
  }
}

async function runDataImportCli(args: string[]): Promise<void> {
  const bundlePath = args[0] === undefined ? undefined : resolve(args[0]);
  if (bundlePath === undefined) {
    throw new Error(
      "Usage: nimbus data import <path.tar.gz> [--passphrase <pw> | --recovery-seed <mnemonic>] [--yes]",
    );
  }
  const passIdx = args.indexOf("--passphrase");
  const seedIdx = args.indexOf("--recovery-seed");
  const passphrase = passIdx >= 0 ? args[passIdx + 1] : undefined;
  const recoverySeed = seedIdx >= 0 ? args[seedIdx + 1] : undefined;
  const yes = args.includes("--yes");
  const scriptConsentSource = parseScriptConsentSource(args);
  if (passphrase === undefined && recoverySeed === undefined) {
    throw new Error("Provide either --passphrase or --recovery-seed");
  }
  await withClient(
    { yes, ...(scriptConsentSource === undefined ? {} : { scriptConsentSource }) },
    async (client) => {
      const result = await client.call<{
        credentialsRestored: number;
        oauthEntriesFlagged: number;
        indexRestorePending?: boolean;
      }>("data.import", { bundlePath, passphrase, recoverySeed });
      console.log(`[ok] restored ${String(result.credentialsRestored)} credentials`);
      if (result.indexRestorePending === true) {
        console.log(
          "[ok] the backup's index replaces the current one when the gateway next starts: run `nimbus stop`, then `nimbus start` (or Quit Nimbus from the tray and open it again). The current index is kept under backups/.",
        );
      }
      if (result.oauthEntriesFlagged > 0) {
        console.log(
          `[warn] ${String(result.oauthEntriesFlagged)} OAuth entries may require re-auth on next sync`, // NOSONAR — count only, no credential values
        );
      }
    },
  );
}

async function runDataDeleteCli(args: string[]): Promise<void> {
  const svcIdx = args.indexOf("--service");
  if (svcIdx < 0) throw new Error("Usage: nimbus data delete --service <name> [--dry-run] [--yes]");
  const service = args[svcIdx + 1];
  const dryRun = args.includes("--dry-run");
  const yes = args.includes("--yes");
  const scriptConsentSource = parseScriptConsentSource(args);
  await withClient(
    { yes, ...(scriptConsentSource === undefined ? {} : { scriptConsentSource }) },
    async (client) => {
      const pre = await client.call<{
        preflight: {
          itemsToDelete: number;
          itemHistoryRowsToDelete?: number;
          incidentRecordsToDelete?: number;
          pushedBriefsToDelete?: number;
          blameLinesToDelete?: number;
          vaultEntriesToDelete: number;
        };
        deleted: boolean;
      }>("data.delete", { service, dryRun: true });
      console.log(`Service: ${service}`);
      console.log(`  Items to delete: ${String(pre.preflight.itemsToDelete)}`);
      // Item history can outlive its items, so it is counted on its own (older gateways omit it).
      if (typeof pre.preflight.itemHistoryRowsToDelete === "number") {
        console.log(
          `  Item history rows to delete: ${String(pre.preflight.itemHistoryRowsToDelete)}`,
        );
      }
      // Incident records and pushed briefs that cite the service go with it (older gateways omit them).
      if (typeof pre.preflight.incidentRecordsToDelete === "number") {
        console.log(
          `  Incident records to delete: ${String(pre.preflight.incidentRecordsToDelete)}`,
        );
      }
      if (typeof pre.preflight.pushedBriefsToDelete === "number") {
        console.log(`  Pushed briefs to delete: ${String(pre.preflight.pushedBriefsToDelete)}`);
      }
      // The blame cache goes with the blame and filesystem connectors (older gateways omit it).
      if (
        typeof pre.preflight.blameLinesToDelete === "number" &&
        pre.preflight.blameLinesToDelete > 0
      ) {
        console.log(`  Blame lines to delete: ${String(pre.preflight.blameLinesToDelete)}`);
      }
      console.log(`  Vault entries to delete: ${String(pre.preflight.vaultEntriesToDelete)}`);
      if (dryRun) return;
      assertDestructiveDeleteAllowed({ yes, scriptConsentSource });
      const result = await client.call<{ deleted: boolean }>("data.delete", {
        service,
        dryRun: false,
      });
      console.log(result.deleted ? "[ok] deletion complete" : "[fail] deletion did not run");
    },
  );
}
