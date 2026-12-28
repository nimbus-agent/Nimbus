// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const mod = await import("../scaffold.ts");
export const {
  SCAFFOLD_MCP_SDK_VERSION,
  buildExtensionScaffoldFiles,
  buildScaffoldFiles,
  parseScaffoldArgs,
  runScaffold,
} = mod;

export function fileContent(files: ReturnType<typeof buildScaffoldFiles>, path: string): string {
  const f = files.find((x) => x.path.join("/") === path);
  if (f === undefined) throw new Error(`missing ${path}`);
  return f.content;
}

/**
 * Where `pkg` is installed for code under `from`, found the way Node resolution walks up: the
 * nearest `node_modules/<pkg>` at or above `from`. Not a hard-coded package directory, because
 * the answer depends on Bun's linker — the isolated layout puts the CLI's own dependencies under
 * `packages/cli/node_modules`, the hoisted one (used on the Windows CI leg so `node_modules`
 * can be cached) puts them at the repo root.
 */
export function installedPackageDir(pkg: string, from: string): string {
  let dir = from;
  for (;;) {
    const candidate = join(dir, "node_modules", ...pkg.split("/"));
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`${pkg} is not installed at or above ${from}`);
    dir = parent;
  }
}
