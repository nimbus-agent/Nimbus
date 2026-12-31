import { resolve } from "node:path";
import type { IPCClient } from "../ipc-client/index.ts";
import {
  type ArchivePassphraseRequest,
  assertArchivePassphraseCanBeRead,
  flagValue,
  readArchivePassphrase,
} from "../lib/archive-passphrase.ts";
import { assertDestructiveDeleteAllowed, parseScriptConsentSource } from "../lib/data-helpers.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { defaultSecretInputIo, type SecretInputIo } from "../lib/secret-input.ts";
import { stripControlChars } from "../lib/strip-control-chars.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { requireProfilePaths } from "../paths.ts";

export { assertDestructiveDeleteAllowed, parseScriptConsentSource } from "../lib/data-helpers.ts";

const EXPORT_USAGE =
  "Usage: nimbus data export --output <path.tar.gz> [--passphrase <pw>] [--no-index] [--yes] (without --passphrase it is asked for, input hidden, or read from stdin when stdin is not a terminal)";

/** Every flag each command takes: the token after `--passphrase` or `--recovery-seed` is its value unless it is one of these. */
const EXPORT_FLAGS = ["--output", "--passphrase", "--no-index", "--yes", "--script-consent-source"];
const IMPORT_FLAGS = ["--passphrase", "--recovery-seed", "--yes", "--script-consent-source"];

const IMPORT_USAGE =
  "Usage: nimbus data import <path.tar.gz> [--passphrase <pw> | --recovery-seed <mnemonic>] [--yes] (with neither, the passphrase is asked for, input hidden, or read from stdin when stdin is not a terminal)";

export async function runData(
  args: string[],
  // Built on use: reading `process.stdin.isTTY` at import time would fix it for every test.
  io: SecretInputIo = defaultSecretInputIo(),
): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "export":
      return runDataExportCli(rest, io);
    case "import":
      return runDataImportCli(rest, io);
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

/**
 * A gated `data.*` call answers `{ status: "rejected", reason }` in place of its result when the
 * approval is declined or times out. Unread, a declined export printed "wrote bundle to undefined"
 * and exited 0.
 */
function throwIfDeclined(result: unknown, what: string): void {
  if (typeof result !== "object" || result === null) return;
  const { status, reason } = result as { status?: unknown; reason?: unknown };
  if (status !== "rejected") return;
  const why = typeof reason === "string" ? stripControlChars(reason) : "no reason given";
  throw new Error(`The ${what} was not approved: ${why}`);
}

async function runDataExportCli(args: string[], io: SecretInputIo): Promise<void> {
  const outIdx = args.indexOf("--output");
  const noIndex = args.includes("--no-index");
  const yes = args.includes("--yes");
  const scriptConsentSource = parseScriptConsentSource(args);
  if (outIdx < 0) {
    throw new Error(EXPORT_USAGE);
  }
  // Twice at a terminal: this passphrase seals a NEW archive, and a mistyped one opens nothing.
  const wanted: ArchivePassphraseRequest = {
    fromArgv: flagValue(args, "--passphrase", EXPORT_USAGE, EXPORT_FLAGS),
    confirm: true,
    approvalIsScripted: yes || scriptConsentSource !== undefined,
    nothing: "nothing was written",
  };
  assertArchivePassphraseCanBeRead(io, wanted);
  // Resolved HERE: the gateway runs in its own folder, so a relative path landed there (the
  // v12.7.3 smoke pass found `%USERPROFILE%\Documents\…` from PowerShell written inside the app's
  // working folder). The gateway now refuses a relative path.
  const rawOutput = args[outIdx + 1];
  const output = rawOutput === undefined ? undefined : resolve(rawOutput);
  await withClient(
    { yes, ...(scriptConsentSource === undefined ? {} : { scriptConsentSource }) },
    async (client) => {
      // Read inside the connection: a stopped gateway is reported before anyone types a secret.
      const passphrase = await readArchivePassphrase(io, wanted);
      const result = await client.call<DataExportResultLike>("data.export", {
        output,
        passphrase,
        includeIndex: !noIndex,
      });
      throwIfDeclined(result, "export");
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
  console.log(
    `Not in the bundle: your settings. To move them too, copy nimbus.toml and any nimbus.<profile>.toml from ${requireProfilePaths().configDir}`,
  );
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

async function runDataImportCli(args: string[], io: SecretInputIo): Promise<void> {
  const bundlePath = args[0] === undefined ? undefined : resolve(args[0]);
  if (bundlePath === undefined) {
    throw new Error(IMPORT_USAGE);
  }
  // Before any input is read: `--recovery-seed` with no value is a mistake, not "no seed", and
  // taking it for the latter would go on to ask for a passphrase or to read stdin.
  const recoverySeed = flagValue(args, "--recovery-seed", IMPORT_USAGE, IMPORT_FLAGS);
  const yes = args.includes("--yes");
  const scriptConsentSource = parseScriptConsentSource(args);
  const fromArgv = flagValue(args, "--passphrase", IMPORT_USAGE, IMPORT_FLAGS);
  // The seed opens the archive by itself, so with it nobody is asked for a passphrase.
  const wanted: ArchivePassphraseRequest | undefined =
    recoverySeed !== undefined && fromArgv === undefined
      ? undefined
      : {
          fromArgv,
          confirm: false,
          approvalIsScripted: yes || scriptConsentSource !== undefined,
          nothing: "nothing was restored",
        };
  if (wanted !== undefined) assertArchivePassphraseCanBeRead(io, wanted);
  await withClient(
    { yes, ...(scriptConsentSource === undefined ? {} : { scriptConsentSource }) },
    async (client) => {
      const passphrase = wanted === undefined ? undefined : await readArchivePassphrase(io, wanted);
      const result = await client.call<{
        credentialsRestored: number;
        oauthEntriesFlagged: number;
        indexRestorePending?: boolean;
      }>("data.import", { bundlePath, passphrase, recoverySeed });
      throwIfDeclined(result, "import");
      console.log(`[ok] restored ${String(result.credentialsRestored)} credentials`);
      console.log(
        `Settings are not part of a bundle: copy nimbus.toml and any nimbus.<profile>.toml from the old install to ${requireProfilePaths().configDir}`,
      );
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
          service?: string;
          itemsToDelete: number;
          itemHistoryRowsToDelete?: number;
          incidentRecordsToDelete?: number;
          pushedBriefsToDelete?: number;
          blameLinesToDelete?: number;
          peopleToDelete?: number;
          vaultEntriesToDelete: number;
        };
        deleted: boolean;
      }>("data.delete", { service, dryRun: true });
      console.log(`Service: ${pre.preflight.service ?? service}`);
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
      // The people no other service knows (older gateways leave them, and omit the count).
      if ((pre.preflight.peopleToDelete ?? 0) > 0) {
        console.log(`  Records of people to delete: ${String(pre.preflight.peopleToDelete)}`);
      }
      console.log(`  Vault entries to delete: ${String(pre.preflight.vaultEntriesToDelete)}`);
      if (dryRun) return;
      assertDestructiveDeleteAllowed({ yes, scriptConsentSource });
      const result = await client.call<{ deleted: boolean }>("data.delete", {
        service,
        dryRun: false,
      });
      throwIfDeclined(result, "deletion");
      console.log(result.deleted ? "[ok] deletion complete" : "[fail] deletion did not run");
    },
  );
}
