#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import { UNBUNDLED_CONNECTOR_IDS } from "../packages/gateway/src/connectors/connector-catalog.ts";
import { isRetiredConnector } from "../packages/gateway/src/connectors/retired-connectors.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
export const CONNECTOR_PACKAGE = "@nimbus-dev/connectors";
const OUT = join(
  REPO_ROOT,
  "packages",
  "gateway",
  "src",
  "connectors",
  "bundled-connector-registry.ts",
);

/**
 * A connector id: lowercase letters, digits and hyphens.
 *
 * The SAME shape the standalone launcher validates before joining an id into a path. Filtering
 * only on "a subpath export with no further slash" was not enough: 0.2.0 added `./package.json`
 * to the exports map, which has no slash after `./` and was duly counted as a connector called
 * "package.json". The registry-drift audit caught it immediately, which is the whole reason that
 * gate exists — the alternative was a compiled binary carrying an import of a connector that does
 * not exist.
 */
const CONNECTOR_ID_RE = /^[a-z0-9-]+$/;

/**
 * Every connector the installed `@nimbus-dev/connectors` exposes.
 *
 * Derived from the package's `exports` map, which is the only thing that decides what a consumer
 * can actually import. This used to scan `packages/mcp-connectors` for directories containing
 * `src/server.ts`; that stopped being the right question when the connectors moved out, because a
 * connector present in the package but absent from its exports map is unreachable — exactly the
 * shape of the bug that shipped in 0.1.0, where `shared/connector-mode.ts` was packed but not
 * exported.
 *
 * Subpath exports with a further segment (`./shared/connector-mode.ts`) are not connectors and are
 * filtered out; so is the root export.
 */
/**
 * The installed package's own directory.
 *
 * Resolved through a subpath the package DOES export, then walked up to the manifest — rather than
 * `require("<pkg>/package.json")`, which fails: an exports map is a whitelist and this package does
 * not list `./package.json`. Exporting it would be the conventional fix and is worth doing next
 * time that package is published; walking up needs no release and does not depend on which
 * subpath happens to be exported.
 */
function connectorPackageDir(packageName: string): string {
  // Resolved from the GATEWAY's manifest, not this script's location: the gateway is the package's
  // consumer and the dependency is declared there, so that is where node resolution can see it.
  const require = createRequire(join(REPO_ROOT, "packages", "gateway", "package.json"));
  let dir = dirname(require.resolve(`${packageName}/shared/connector-mode.ts`));
  for (let up = 0; up < 8; up++) {
    const candidate = join(dir, "package.json");
    try {
      const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as Record<string, unknown>)["name"] === packageName
      ) {
        return dir;
      }
    } catch {
      // Not this level — keep walking.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`cannot locate the ${packageName} package root`);
}

/** Every connector id the package exports, including the ones the gateway no longer bundles. */
export function exportedConnectorIds(packageName: string = CONNECTOR_PACKAGE): string[] {
  const manifest: unknown = JSON.parse(
    readFileSync(join(connectorPackageDir(packageName), "package.json"), "utf8"),
  );
  const exportsMap =
    typeof manifest === "object" && manifest !== null
      ? (manifest as Record<string, unknown>)["exports"]
      : undefined;
  if (typeof exportsMap !== "object" || exportsMap === null) {
    throw new Error(`${packageName} has no exports map — cannot derive the connector list`);
  }
  return Object.keys(exportsMap)
    .filter((k) => k.startsWith("./"))
    .map((k) => k.slice(2))
    .filter((id) => CONNECTOR_ID_RE.test(id))
    .sort((a, b) => a.localeCompare(b));
}

/** The connectors the gateway bundles: what the package exports, less the unbundled and retired. */
export function bundledConnectorIds(packageName: string = CONNECTOR_PACKAGE): string[] {
  const unbundled: readonly string[] = UNBUNDLED_CONNECTOR_IDS;
  // Package ids use hyphens (`google-photos`), catalog ids underscores.
  return exportedConnectorIds(packageName).filter(
    (id) => !unbundled.includes(id) && !isRetiredConnector(id.replaceAll("-", "_")),
  );
}

/**
 * Where a connector entrypoint is imported FROM: a bare specifier into `@nimbus-dev/connectors`,
 * the published package the connectors live in.
 *
 * That `bun build --compile` embeds a BARE-specifier dynamic import as reliably as a relative one
 * was measured before the switch: against the published 0.1.1 tarball, a compiled binary booted
 * all 94 connectors with the same verdict as the relative build — 89 answered, 5 refused without
 * credentials, 0 failed.
 *
 * There used to be a second form. `NIMBUS_CONNECTOR_SPECIFIER=workspace` emitted a relative import
 * into `packages/mcp-connectors`, kept as a bisection tool while that in-repo copy still existed.
 * #1347 deleted the copy, after which the form could only generate imports that do not resolve.
 */
function specifierFor(id: string): string {
  return `${CONNECTOR_PACKAGE}/${id}`;
}

function render(ids: readonly string[]): string {
  const entries = ids
    .map((id) => `  ${JSON.stringify(id)}: () => import("${specifierFor(id)}"),`)
    .join("\n");
  return `// GENERATED by scripts/gen-bundled-connector-registry.ts — do not edit by hand.
// Re-run: bun run gen:connector-registry
//
// Every first-party connector entrypoint, as a lazy dynamic import. The imports are static enough
// for the bundler to retain all ${ids.length} in the compiled gateway binary, and lazy enough that
// only the requested connector is ever evaluated.

export const BUNDLED_CONNECTORS: Readonly<Record<string, () => Promise<unknown>>> = {
${entries}
};
`;
}

if (import.meta.main) {
  const ids = bundledConnectorIds();
  writeFileSync(OUT, render(ids));
  // Biome's FORMATTER strips unnecessary quotes from object keys, and it is the authority on which
  // ids need them (`"monte-carlo"` does, `airflow` does not). Formatting the output here keeps the
  // generated file canonical by construction rather than duplicating that policy in `render()`,
  // which would silently rot the next time the formatter's rules change. Without this the file
  // fails `bun run lint`.
  const fmt = Bun.spawnSync(["bunx", "biome", "check", "--write", OUT], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (fmt.exitCode !== 0) {
    console.error("gen-bundled-connector-registry: biome failed to format the generated file");
    process.exit(1);
  }
  console.log(`wrote ${OUT} with ${ids.length} connectors`);
}
