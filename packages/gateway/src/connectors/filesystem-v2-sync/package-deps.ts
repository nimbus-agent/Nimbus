// The dependencies each `package.json` under a root declares.

import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { SyncContext } from "../../sync/types.ts";
import { isExcluded } from "../filesystem-v2-code-files.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "filesystem";

function listPackageJsonFiles(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (found.length >= maxFiles || depth > 8) {
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (found.length >= maxFiles) {
        return;
      }
      const name = String(ent.name);
      if (exclude.includes(name)) {
        continue;
      }
      const full = join(dir, name);
      const rel = relative(root, full);
      if (isExcluded(rel, exclude)) {
        continue;
      }
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && name === "package.json") {
        found.push(full);
      }
    }
  };
  walk(root, 0);
  return found;
}

function parsePackageJsonDeps(path: string): { name: string; version: string; kind: string }[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  let j: unknown;
  try {
    j = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (j === null || typeof j !== "object" || Array.isArray(j)) {
    return [];
  }
  const rec = j as Record<string, unknown>;
  const out: { name: string; version: string; kind: string }[] = [];
  const dep = rec["dependencies"];
  const devDep = rec["devDependencies"];
  const add = (o: unknown, kind: string): void => {
    if (o === null || typeof o !== "object" || Array.isArray(o)) {
      return;
    }
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (typeof v === "string" && k !== "") {
        out.push({ name: k, version: v, kind });
      }
    }
  };
  add(dep, "dependency");
  add(devDep, "devDependency");
  return out;
}

export function syncFilesystemPackageDeps(
  ctx: SyncContext,
  root: string,
  exclude: readonly string[],
  rk: string,
  now: number,
): { upserted: number; bytes: number } {
  let upserted = 0;
  let bytes = 0;
  const manifests = listPackageJsonFiles(root, exclude, 80);
  for (const manifestPath of manifests) {
    const deps = parsePackageJsonDeps(manifestPath);
    bytes += deps.length * 40;
    const rel = relative(root, manifestPath);
    for (const d of deps) {
      const extId = `dep:${rk}:${rel.replaceAll("\\", "/")}:${d.name}:${d.kind}`;
      ctx.upsertItem({
        service: SERVICE_ID,
        type: "dependency",
        externalId: extId,
        title: `${d.name}@${d.version}`,
        bodyPreview: d.kind,
        url: null,
        canonicalUrl: null,
        modifiedAt: now,
        authorId: null,
        metadata: {
          packageName: d.name,
          version: d.version,
          kind: d.kind,
          manifestPath: rel,
          repoRoot: root,
        },
        pinned: false,
        syncedAt: now,
      });
      upserted += 1;
    }
  }
  return { upserted, bytes };
}
