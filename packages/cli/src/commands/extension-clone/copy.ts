/** Unpacks the staged bytes and writes the editable copy, removing it again on any failure. */

import { constants, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type InspectedPackage,
  inspectPackage,
  RegistryError,
  readManifestRepository,
} from "@nimbus-dev/registry-format";
import { stripControlChars as clean } from "../../lib/strip-control-chars.ts";
import {
  ARCHIVE_NAME,
  type CloneDeps,
  CloneRefusal,
  type CloneSource,
  errnoCode,
  errorMessage,
  type Plan,
} from "./context.ts";
import { verifiedText } from "./report.ts";

const MANIFEST_FILE = "nimbus.extension.json";
const NOTES_FILE = "CLONED_FROM.md";

// ---- phases 4-6: unpack, copy, rewrite, record -----------------------------------------------

/** Whether `p` is below `root` (never `root` itself); both absolute. Exported for its tests. */
export function isStrictlyInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel !== "" && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

function copyFiles(files: readonly string[], from: string, into: string): void {
  const fromRoot = resolve(from);
  const intoRoot = resolve(into);
  for (const rel of files) {
    const source = resolve(fromRoot, rel);
    const dest = resolve(intoRoot, rel);
    if (!isStrictlyInside(fromRoot, source) || !isStrictlyInside(intoRoot, dest)) {
      throw new CloneRefusal(`package file ${clean(rel)} is outside the package; refused`, 1);
    }
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(source, dest, constants.COPYFILE_EXCL);
  }
}

function rewriteManifest(manifest: Record<string, unknown>, plan: Plan): string {
  const { signature: _signature, publisher: _publisher, ...rest } = manifest;
  if (plan.publisher === undefined || plan.newId === undefined) {
    return `${JSON.stringify(rest, null, 2)}\n`;
  }
  // The original publisher's funding links never travel into a copy someone else will publish.
  const { funding: _funding, ...own } = rest;
  const out = { ...own, id: plan.newId, publisher: { id: plan.publisher } };
  return `${JSON.stringify(out, null, 2)}\n`;
}

function notesText(src: CloneSource, repository: string | null, now: Date): string {
  const v = src.verifiedPublisher;
  const verified =
    v === null ? "Unverified publisher" : `${verifiedText(v)} (verified ${clean(v.verifiedAt)})`;
  const lines = [
    `# Cloned from ${clean(src.id)}`,
    "",
    "This directory is an editable copy of a published Nimbus extension. The original",
    "publisher's identity and signature were removed; sign it as yourself before you publish it.",
    "",
    `- Original id: ${clean(src.id)}`,
    `- Version: ${clean(src.version)}`,
    `- Channel: ${clean(src.channel)}`,
    `- Registry: ${clean(src.registry)}`,
    `- Publisher id: ${clean(src.publisherId)}`,
    `- Publisher key fingerprint: ${clean(src.keyFingerprint)}`,
    `- ${verified}`,
    `- Cloned at: ${now.toISOString()}`,
  ];
  if (repository !== null) lines.push(`- Repository: https://github.com/${clean(repository)}`);
  return `${lines.join("\n")}\n`;
}

/** Creates `--into` (non-recursive); one that appeared since the check is refused. */
function createInto(into: string): void {
  try {
    mkdirSync(into);
  } catch (e) {
    if (errnoCode(e) === "EEXIST") {
      throw new CloneRefusal(`${clean(into)} appeared while cloning; nothing was written`, 1);
    }
    throw new CloneRefusal(clean(errorMessage(e)), 1);
  }
}

/** The package must be the extension asked for; checked before `--into` is created. */
function checkManifestId(inspected: InspectedPackage, src: CloneSource): void {
  const mid = inspected.manifest["id"];
  if (mid !== src.id) {
    throw new CloneRefusal(
      `the package's manifest names ${clean(String(mid))}, not ${clean(src.id)}; nothing was written`,
      1,
    );
  }
}

/** Fills the `--into` clone just created; any failure removes it (clone created it). */
function populateInto(
  plan: Plan,
  src: CloneSource,
  inspected: InspectedPackage,
  extracted: string,
  now: Date,
): void {
  createInto(plan.into);
  try {
    copyFiles(inspected.files, extracted, plan.into);
    writeFileSync(join(plan.into, MANIFEST_FILE), rewriteManifest(inspected.manifest, plan));
    const repository = readManifestRepository(inspected.manifest) ?? null;
    writeFileSync(join(plan.into, NOTES_FILE), notesText(src, repository, now));
  } catch (e) {
    rmSync(plan.into, { recursive: true, force: true });
    if (e instanceof CloneRefusal) throw e;
    throw new CloneRefusal(
      `could not write the copy: ${clean(errorMessage(e))}; ${clean(plan.into)} was removed`,
      1,
    );
  }
}

export async function writeCopy(
  plan: Plan,
  src: CloneSource,
  bytes: Buffer,
  deps: CloneDeps,
): Promise<InspectedPackage> {
  const work = mkdtempSync(join(deps.tmpDir, "nimbus-clone-"));
  try {
    const tgz = join(work, ARCHIVE_NAME);
    writeFileSync(tgz, bytes, { mode: 0o600 });
    let inspected: InspectedPackage;
    try {
      inspected = await inspectPackage(tgz, work);
    } catch (e) {
      // A registry rule (size, entry type, manifest) or tar's own refusal; nothing is in `--into` yet.
      const detail =
        e instanceof RegistryError ? e.message : `ERR_REGISTRY_EXTRACT_FAILED: ${errorMessage(e)}`;
      throw new CloneRefusal(clean(detail), 1);
    }
    checkManifestId(inspected, src);
    populateInto(plan, src, inspected, join(work, "x"), deps.now());
    return inspected;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
