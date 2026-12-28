import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import {
  type ExtensionRow,
  listExtensions,
  setExtensionEnabled,
  touchExtensionVerifiedAt,
} from "../automation/extension-store.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";
import { sha256HexEqualConstantTime } from "../util/timing-safe-compare.ts";
import type { NimbusVault } from "../vault/index.ts";
import { hardDisablePreT2Extensions, signatureDisabledRegistry } from "./hard-disable.ts";
import {
  extensionEntryRelPath,
  parseExtensionManifestForRegistry,
  parseExtensionManifestJson,
  resolveExtensionManifestPath,
} from "./manifest.ts";
import { readPublisherKeyFor } from "./publisher-keys.ts";
import {
  maybeRecoverMissingActive,
  sweepOrphanActiveDirsBestEffort,
} from "./verify-crash-recovery.ts";
import { backfillDependencyRowsBestEffort, completenessGuard } from "./verify-dependency-graph.ts";
import {
  errorToHardDisableReason,
  type SignatureDisableReason,
  verifyManifestSignature,
} from "./verify-signature.ts";

function sha256HexOfBytes(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export interface ExtensionMeshHandle {
  stopExtensionClient(extensionId: string): Promise<void>;
}

async function disableAndStopExtension(
  db: Database,
  row: ExtensionRow,
  now: number,
  mesh: ExtensionMeshHandle | undefined,
): Promise<void> {
  setExtensionEnabled(db, row.id, false);
  if (mesh !== undefined) {
    await mesh.stopExtensionClient(row.id);
  }
  touchExtensionVerifiedAt(db, row.id, now);
}

async function runHashVerification(
  db: Database,
  logger: Logger,
  row: ExtensionRow,
  now: number,
  mesh: ExtensionMeshHandle | undefined,
  manifestPath: string | undefined,
): Promise<boolean> {
  if (manifestPath === undefined) {
    logger.warn(
      { extensionId: row.id, installPath: row.install_path },
      "extensions: manifest file missing",
    );
    touchExtensionVerifiedAt(db, row.id, now);
    return false;
  }
  const manifestBytes = readFileSync(manifestPath);
  const manifestHex = sha256HexOfBytes(manifestBytes);
  if (!sha256HexEqualConstantTime(manifestHex, row.manifest_hash)) {
    logger.error(
      { extensionId: row.id, expected: row.manifest_hash, actual: manifestHex },
      "extensions: manifest hash mismatch — extension disabled",
    );
    await disableAndStopExtension(db, row, now, mesh);
    return false;
  }
  const manifest = parseExtensionManifestJson(manifestBytes.toString("utf8"));
  if (manifest.id !== row.id || manifest.version !== row.version) {
    logger.warn(
      { extensionId: row.id, manifestId: manifest.id, manifestVersion: manifest.version },
      "extensions: manifest id/version differs from registry",
    );
  }
  const entryRel = extensionEntryRelPath(manifest);
  const entryPath = join(row.install_path, entryRel);
  if (!existsSync(entryPath)) {
    logger.warn({ extensionId: row.id, entryPath }, "extensions: entry file missing");
    touchExtensionVerifiedAt(db, row.id, now);
    return false;
  }
  const entryBytes = readFileSync(entryPath);
  const entryHex = sha256HexOfBytes(entryBytes);
  if (!sha256HexEqualConstantTime(entryHex, row.entry_hash)) {
    logger.error(
      { extensionId: row.id, expected: row.entry_hash, actual: entryHex },
      "extensions: entry hash mismatch — extension disabled",
    );
    await disableAndStopExtension(db, row, now, mesh);
    return false;
  }
  return true;
}

async function verifyOneExtension(
  db: Database,
  logger: Logger,
  row: ExtensionRow,
  now: number,
  mesh?: ExtensionMeshHandle,
  recoveryExtensionsDir?: string,
): Promise<void> {
  const recovered = maybeRecoverMissingActive(db, logger, row, now, recoveryExtensionsDir);
  if (!recovered) return;
  // A promotion rewrote the row (version and measured hashes); verify against that, not the
  // snapshot taken before it.
  const current = listExtensions(db).find((r) => r.id === row.id) ?? row;

  const manifestPath = resolveExtensionManifestPath(current.install_path);
  try {
    const reachedEnd = await runHashVerification(db, logger, current, now, mesh, manifestPath);
    if (!reachedEnd) return;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.warn({ extensionId: row.id, err: msg }, "extensions: verify failed");
  }
  touchExtensionVerifiedAt(db, row.id, now);
}

export function verifyOneExtensionStrict(row: ExtensionRow): boolean {
  const manifestPath = resolveExtensionManifestPath(row.install_path);
  if (manifestPath === undefined) return false;
  let manifestBytes: Buffer;
  try {
    manifestBytes = readFileSync(manifestPath);
  } catch {
    return false;
  }
  if (!sha256HexEqualConstantTime(sha256HexOfBytes(manifestBytes), row.manifest_hash)) return false;
  const manifest = parseExtensionManifestJson(manifestBytes.toString("utf8"));
  const entryRel = extensionEntryRelPath(manifest);
  const entryPath = join(row.install_path, entryRel);
  if (!existsSync(entryPath)) return false;
  let entryBytes: Buffer;
  try {
    entryBytes = readFileSync(entryPath);
  } catch {
    return false;
  }
  return sha256HexEqualConstantTime(sha256HexOfBytes(entryBytes), row.entry_hash);
}

export interface VerifyExtensionsSignatureOpts {
  vault: NimbusVault;
}

async function computeRowSignatureReason(
  row: ExtensionRow,
  vault: NimbusVault,
): Promise<SignatureDisableReason | undefined | "skip"> {
  const manifestPath = resolveExtensionManifestPath(row.install_path);
  if (manifestPath === undefined) return "skip";
  let manifestText: string;
  try {
    manifestText = readFileSync(manifestPath, "utf8");
  } catch {
    return "skip";
  }
  let parsed: ReturnType<typeof parseExtensionManifestForRegistry>;
  try {
    parsed = parseExtensionManifestForRegistry(manifestText);
  } catch {
    return "skip";
  }
  const m = parsed.manifest;
  if (m.publisher === undefined) return "skip";
  let rawManifestObj: Record<string, unknown>;
  try {
    rawManifestObj = JSON.parse(manifestText) as Record<string, unknown>;
  } catch {
    return "skip";
  }
  // The key this row was verified with at install (rotation keeps several per publisher).
  const pubkey = await readPublisherKeyFor(
    vault,
    m.publisher.id,
    row.publisher_key_fingerprint ?? null,
  );
  if (pubkey === undefined) {
    return "publisher_key_missing";
  }
  try {
    await verifyManifestSignature(rawManifestObj, pubkey);
  } catch (err) {
    return errorToHardDisableReason(err);
  }
  return undefined;
}

async function runSignatureVerificationPass(
  db: Database,
  logger: Logger,
  signatureOpts: VerifyExtensionsSignatureOpts,
  mesh?: ExtensionMeshHandle,
): Promise<void> {
  signatureDisabledRegistry.reset();
  let signaturesChecked = 0;
  let signatureHardDisabled = 0;
  const failures: { id: string; reason: SignatureDisableReason }[] = [];
  // SERIAL by design (I16): each row reads its publisher key from the OS Vault, and a failed row
  // is disabled, logged and its client stopped before the next row is checked; `failures` feeds
  // the audit row below, so its order must be the registry's, never a race's.
  for (const row of listExtensions(db).filter((r) => r.enabled === 1)) {
    const result = await computeRowSignatureReason(row, signatureOpts.vault); // NOSONAR S9382: I16 startup pass, one row at a time in registry order (see above)
    if (result === "skip") continue;
    signaturesChecked++;
    if (result === undefined) continue;
    setExtensionEnabled(db, row.id, false);
    signatureDisabledRegistry.mark(row.id, result);
    signatureHardDisabled++;
    failures.push({ id: row.id, reason: result });
    logger.error(
      { extensionId: row.id, reason: result },
      "extensions: signature verification failed — extension disabled",
    );
    if (mesh !== undefined) await mesh.stopExtensionClient(row.id); // NOSONAR S9382: I16 fail-closed - the disabled extension's client is stopped before the next row is verified
  }
  appendAuditEntry(db, {
    actionType: "extension.startup_verification",
    hitlStatus: "not_required",
    actionJson: JSON.stringify({
      signatures_checked: signaturesChecked,
      hard_disabled: signatureHardDisabled,
      failures,
    }),
    timestamp: Date.now(),
  });
}

export async function verifyExtensionsBestEffort(
  db: Database,
  logger: Logger,
  mesh?: ExtensionMeshHandle,
  signatureOpts?: VerifyExtensionsSignatureOpts,
  extensionsRoot?: string,
  /** Where crash recovery finds the versions area; separate from `extensionsRoot`, which gates the orphan sweep. */
  recoveryExtensionsDir?: string,
): Promise<void> {
  if (readIndexedUserVersion(db) < 10) {
    return;
  }
  const preT2Disabled = hardDisablePreT2Extensions({ db, logger });
  if (mesh !== undefined) {
    for (const row of preT2Disabled) {
      await mesh.stopExtensionClient(row.id); // NOSONAR S9382: fail-closed - stopped one at a time in registry order; a failed stop rejects the pass before any later stop or verification starts
    }
  }
  const rows = listExtensions(db).filter((r) => r.enabled === 1);
  if (rows.length === 0) {
    return;
  }
  const now = Date.now();
  for (const row of rows) {
    await verifyOneExtension(db, logger, row, now, mesh, recoveryExtensionsDir); // NOSONAR S9382: I16 startup verify - each row may rename dirs, write the DB and audit chain, and stop its client; rows go one at a time in registry order
  }

  if (signatureOpts !== undefined) {
    await runSignatureVerificationPass(db, logger, signatureOpts, mesh);
  }

  const allRows = listExtensions(db);
  const installedFinal: Map<string, string> = new Map();
  const installPathByIdFinal: Map<string, string> = new Map();
  for (const r of allRows) {
    installedFinal.set(r.id, r.version);
    installPathByIdFinal.set(r.id, r.install_path);
  }

  backfillDependencyRowsBestEffort(db, installedFinal, installPathByIdFinal, Date.now(), logger);

  completenessGuard(db, installedFinal, logger);

  if (extensionsRoot !== undefined) {
    sweepOrphanActiveDirsBestEffort(db, extensionsRoot, logger);
  }
}
