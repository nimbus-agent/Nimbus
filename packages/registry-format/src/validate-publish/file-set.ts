/** Which files a package may carry. */

import { RegistryError } from "../errors.ts";
import { EVALS_DIR } from "../eval-suite.ts";
import { type ExtensionManifest, extensionEntryRelPath, isStarterPack } from "../manifest.ts";
import { isPackageFile, PACKAGE_MANIFEST_FILE } from "../package-set.ts";

const DIST_PREFIX = "dist/";

const fileSetInvalid = (detail: string): RegistryError =>
  new RegistryError("ERR_REGISTRY_PACKAGE_FILE_SET", detail);

function isCleanRelPath(rel: string): boolean {
  return rel.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

// Rule 13.
// `inspectPackage` resolves the entry by the same rule, so `entryHash` is the hash of this file.
export function assertFileSet(m: ExtensionManifest, files: string[]): void {
  // A starter pack's entry IS its manifest (`extensionEntryRelPath`), and it carries no code.
  const starterPack = isStarterPack(m);
  const entry = extensionEntryRelPath(m);
  if (!starterPack && (!entry.startsWith(DIST_PREFIX) || !isCleanRelPath(entry))) {
    throw fileSetInvalid(`extension entry ${entry} must be a file inside dist/`);
  }
  if (starterPack) {
    const code = files.find((f) => f.startsWith(DIST_PREFIX));
    if (code !== undefined) {
      throw fileSetInvalid(`package holds ${code}, but a starter pack holds no dist/ files`);
    }
    const evalFile = files.find((f) => f.startsWith(`${EVALS_DIR}/`));
    if (evalFile !== undefined) {
      throw fileSetInvalid(`package holds ${evalFile}, but a starter pack holds no evals/ files`);
    }
  }
  const seen = new Set<string>();
  const folded = new Map<string, string>();
  for (const f of files) {
    if (seen.has(f)) throw fileSetInvalid(`package holds ${f} more than once`);
    seen.add(f);
    // On a case-insensitive client filesystem (Windows, macOS) these overwrite each other.
    const twin = folded.get(f.toLowerCase());
    if (twin !== undefined) {
      throw fileSetInvalid(`package holds ${twin} and ${f}, which differ only by case`);
    }
    folded.set(f.toLowerCase(), f);
    if (!isCleanRelPath(f) || !isPackageFile(f)) {
      throw fileSetInvalid(`package holds ${f}, which is outside the package file set`);
    }
  }
  if (!seen.has(PACKAGE_MANIFEST_FILE) || !seen.has(entry)) {
    throw fileSetInvalid(`package must hold ${PACKAGE_MANIFEST_FILE} and the entry ${entry}`);
  }
}
