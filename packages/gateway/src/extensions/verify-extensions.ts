import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DependencySpec } from "@nimbus-dev/registry-format";
import type { Logger } from "pino";
import semver from "semver";

import {
  type ExtensionRow,
  listExtensions,
  setExtensionEnabled,
  setExtensionKind,
  touchExtensionVerifiedAt,
  updateExtensionRowVersion,
} from "../automation/extension-store.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";
import { sha256HexEqualConstantTime } from "../util/timing-safe-compare.ts";
import type { NimbusVault } from "../vault/index.ts";
import { declaredDependencyEdges, forwardDeps, recordInstall } from "./dependency-store.ts";
import type { ResolvedDep } from "./dependency-types.ts";
import {
  hardDisablePreT2Extensions,
  preT2DisabledRegistry,
  recoveredPendingRehashRegistry,
  signatureDisabledRegistry,
} from "./hard-disable.ts";
import {
  extensionEntryRelPath,
  installedManifestDependsOn,
  installedManifestKind,
  parseExtensionManifestForRegistry,
  parseExtensionManifestJson,
  resolveExtensionManifestPath,
} from "./manifest.ts";
import { rangesOf } from "./manifest-support.ts";
import { missingDependencyRegistry } from "./missing-dependency-registry.ts";
import { computeExtensionPackageHashes } from "./package-hashes.ts";
import { readPublisherKeyFor } from "./publisher-keys.ts";
import { currentSourceRegistry } from "./registry/builtin-registry.ts";
import { resolveDependencyRegistry } from "./registry/dependency-registry.ts";
import { getExtensionSource } from "./registry/registry-store.ts";
import {
  errorToHardDisableReason,
  type SignatureDisableReason,
  verifyManifestSignature,
} from "./verify-signature.ts";
import { newestPrevVersion, prevVersionDir } from "./version-store.ts";

function sha256HexOfBytes(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export interface ExtensionMeshHandle {
  stopExtensionClient(extensionId: string): Promise<void>;
}

/**
 * A promoted version's edges, named as a downgrade names them: each declaration resolved from the
 * extension's recorded source registry (while it still exists under that root key) against the
 * database and the built-in registry, with the air gap off, since naming contacts nothing. Null when
 * it no longer resolves; recovery never throws over a name.
 */
function promotedDependencyEdges(
  db: Database,
  id: string,
  dependsOn: Readonly<Record<string, DependencySpec>> | undefined,
): ResolvedDep[] {
  const source = getExtensionSource(db, id);
  const parent =
    source === undefined
      ? undefined
      : currentSourceRegistry(
          { db },
          { sourceRegistry: source.registry, rootFingerprint: source.rootFingerprint },
        );
  const naming = { db, enforceAirGap: () => false };
  const installed = new Map(listExtensions(db).map((r) => [r.id, r.version] as const));
  return declaredDependencyEdges(
    dependsOn,
    (depId) => installed.get(depId),
    (depId, spec) => {
      if (parent === undefined) return null;
      try {
        return resolveDependencyRegistry(naming, parent, depId, spec).name;
      } catch {
        return null;
      }
    },
  );
}

function tryPromotePrevVersion(
  db: Database,
  logger: Logger,
  row: ExtensionRow,
  now: number,
  activePath: string,
  extensionsDir: string,
): boolean {
  const target = newestPrevVersion(extensionsDir, row.id);
  if (target === undefined) return false;
  try {
    // A slash id nests the install path, and its parent may not exist after a crash.
    mkdirSync(dirname(activePath), { recursive: true });
    renameSync(prevVersionDir(extensionsDir, row.id, target), activePath);
    // The row is made to DESCRIBE the bytes now on disk (version, measured hashes), but they are
    // not blessed: the tree digest stays NULL and the extension stays disabled until the owner
    // adopts them with `extension rehash`. Anything able to write the versions area could have
    // planted that tree, so recovery must not make it look healthy.
    const measured = computeExtensionPackageHashes(activePath);
    const kind = installedManifestKind(activePath);
    // The edges the promoted version declares, not the lost one's: what the lost version added is
    // no longer depended on by this row.
    const edges = promotedDependencyEdges(db, row.id, installedManifestDependsOn(activePath));
    // One transaction: an interruption must not leave a recovered row enabled with a NULL digest.
    db.transaction(() => {
      updateExtensionRowVersion(db, row.id, target, measured.manifestHash, measured.entryHash, now);
      setExtensionKind(db, row.id, kind);
      setExtensionEnabled(db, row.id, false);
      recordInstall(db, row.id, target, edges, now);
    })();
    recoveredPendingRehashRegistry.mark(row.id);
    try {
      appendAuditEntry(db, {
        actionType: "extension.autoUpdate.crash_recovered",
        hitlStatus: "not_required",
        actionJson: JSON.stringify({
          id: row.id,
          promoted_from: target,
          recovered_active: activePath,
          requires_rehash: true,
        }),
        timestamp: now,
      });
    } catch (e) {
      logger.warn(
        { extensionId: row.id, err: e instanceof Error ? e.message : String(e) },
        "extensions: crash-recovery audit append failed",
      );
    }
    logger.warn(
      { extensionId: row.id, promotedFrom: target },
      "extensions: auto-update crash-recovered — promoted previous version, left disabled pending `extension rehash`",
    );
    return true;
  } catch (e) {
    logger.error(
      { extensionId: row.id, target, err: e instanceof Error ? e.message : String(e) },
      "extensions: crash-recovery promote rename failed",
    );
    return false;
  }
}

function maybeRecoverMissingActive(
  db: Database,
  logger: Logger,
  row: ExtensionRow,
  now: number,
  extensionsDir: string | undefined,
): boolean {
  const activePath = row.install_path;
  if (existsSync(activePath)) return true;

  // The versions area is a sibling of the extensions dir, and an id containing `/` nests the
  // install path deeper, so the dir cannot be derived from the row: without it, never guess.
  if (extensionsDir === undefined) {
    logger.warn(
      { extensionId: row.id },
      "extensions: crash recovery skipped — extensions dir not provided",
    );
  } else if (tryPromotePrevVersion(db, logger, row, now, activePath, extensionsDir)) {
    return true;
  }

  setExtensionEnabled(db, row.id, false);
  try {
    appendAuditEntry(db, {
      actionType: "extension.autoUpdate.crash_recovery_failed",
      hitlStatus: "not_required",
      actionJson: JSON.stringify({
        id: row.id,
        reason: "auto_update_install_path_missing",
        install_path: activePath,
      }),
      timestamp: now,
    });
  } catch {
    /* best-effort audit */
  }
  touchExtensionVerifiedAt(db, row.id, now);
  return false;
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

function backfillDependencyRowsBestEffort(
  db: Database,
  installed: ReadonlyMap<string, string>,
  installPathById: ReadonlyMap<string, string>,
  now: number,
  logger: Logger,
): void {
  for (const [id, version] of installed) {
    if (forwardDeps(db, id).length > 0) continue;
    const installPath = installPathById.get(id);
    if (installPath === undefined) continue;
    const manifestPath = resolveExtensionManifestPath(installPath);
    if (manifestPath === undefined) continue;
    try {
      const raw = readFileSync(manifestPath, "utf8");
      const parsed = parseExtensionManifestJson(raw);
      const dependsOn = rangesOf(parsed.dependsOn);
      if (Object.keys(dependsOn).length === 0) continue;
      const deps: ResolvedDep[] = Object.entries(dependsOn).map(([depId, range]) => ({
        id: depId,
        range,
        resolvedVersion: installed.get(depId) ?? "unknown",
        registry: null,
      }));
      recordInstall(db, id, version, deps, now);
    } catch (e) {
      logger.warn(
        { extensionId: id, error: e instanceof Error ? e.message : String(e) },
        "extensions: backfill failed (skipping)",
      );
    }
  }
}

type DependencyRow = { extension_id: string; depends_on_id: string; range: string };

/*
 * Classify one extension_dependency row: returns the registry mark to record —
 * dependency_missing when the dependency is unusable, dependency_unsatisfied
 * when the installed version is out of range — or null when satisfied. The
 * caller owns the registry mutation and the fixpoint loop.
 */
function evaluateDependencyRow(
  r: DependencyRow,
  installed: ReadonlyMap<string, string>,
  isUsable: (id: string) => boolean,
): Parameters<typeof missingDependencyRegistry.mark>[0] | null {
  if (!isUsable(r.depends_on_id)) {
    return {
      extensionId: r.extension_id,
      reason: "dependency_missing",
      missingDepId: r.depends_on_id,
      requiredRange: r.range,
    };
  }
  const depVersion = installed.get(r.depends_on_id);
  let satisfies = false;
  try {
    satisfies = depVersion !== undefined && semver.satisfies(depVersion, r.range);
  } catch {
    satisfies = false;
  }
  if (satisfies) {
    return null;
  }
  return {
    extensionId: r.extension_id,
    reason: "dependency_unsatisfied",
    missingDepId: r.depends_on_id,
    requiredRange: r.range,
    ...(depVersion === undefined ? {} : { observedVersion: depVersion }),
  };
}

function completenessGuard(
  db: Database,
  installed: ReadonlyMap<string, string>,
  logger: Logger,
): void {
  missingDependencyRegistry.reset();

  const isUsable = (id: string): boolean => {
    if (!installed.has(id)) return false;
    if (signatureDisabledRegistry.has(id)) return false;
    if (preT2DisabledRegistry.has(id)) return false;
    if (missingDependencyRegistry.has(id)) return false;
    return true;
  };

  const rows = db
    .query("SELECT extension_id, depends_on_id, range FROM extension_dependency")
    .all() as Array<{ extension_id: string; depends_on_id: string; range: string }>;

  let changed = true;
  while (changed) {
    changed = false;
    for (const r of rows) {
      if (missingDependencyRegistry.has(r.extension_id)) continue;
      const mark = evaluateDependencyRow(r, installed, isUsable);
      if (mark !== null) {
        missingDependencyRegistry.mark(mark);
        changed = true;
      }
    }
  }

  if (missingDependencyRegistry.count() > 0) {
    logger.warn(
      { count: missingDependencyRegistry.count() },
      "extensions: dependency completeness guard found missing/unsatisfied dependencies",
    );
  }
}

function sweepOrphanActiveDirsBestEffort(
  db: Database,
  extensionsRoot: string,
  logger: Logger,
): readonly string[] {
  const removed: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(extensionsRoot, { withFileTypes: true });
  } catch {
    return removed;
  }
  // A namespaced id (`acme/foo`) lives at `<root>/acme/foo`, so the top-level
  // directory is its first segment: keep every directory some row lives under.
  const liveTopLevel = new Set<string>();
  for (const r of db.query("SELECT id FROM extension").all() as { id: string }[]) {
    liveTopLevel.add(r.id.replaceAll("\\", "/").split("/")[0] ?? r.id);
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    if (liveTopLevel.has(id)) continue;
    try {
      rmSync(join(extensionsRoot, id), { recursive: true, force: true });
      removed.push(id);
      logger.warn(
        { orphanId: id },
        "extensions: removed orphan extension directory (no extension row)",
      );
    } catch {
      /* swallow */
    }
  }
  return removed;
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
