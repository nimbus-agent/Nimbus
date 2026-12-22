/** Scans a whole connector folder and derives the signals a manifest record has to cover. */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ConnectorSignals } from "./gaps-file.ts";
import { scanSource, sorted } from "./source-scan.ts";

/** The signal for a connector that shells out with no command the scan could read. */
const UNREADABLE_CLI = "(shells out, command not readable)";

function listTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      out.push(...listTsFiles(p));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(p);
    }
  }
  return out;
}

export interface ConnectorScan {
  readonly hosts: ReadonlySet<string>;
  readonly bareHosts: ReadonlySet<string>;
  readonly signals: ConnectorSignals;
  readonly files: readonly string[];
}

/**
 * The connector's own files, then everything they import relatively, transitively. Shell-outs and
 * env names count from its own files only: a shared helper the connector imports for something
 * else says nothing about what this connector does.
 */
export function scanConnector(srcDir: string, packageRoot: string): ConnectorScan {
  const own = listTsFiles(srcDir);
  const seen = new Set<string>(own);
  const queue = [...own];
  const hosts = new Set<string>();
  const bareHosts = new Set<string>();
  const dynamicUrls = new Set<string>();
  const env = new Set<string>();
  const arrays = new Set<string>();
  let shellsOut = false;
  const ownFiles = new Set(own);
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    const scan = scanSource(readFileSync(file, "utf8"));
    for (const host of scan.hosts) hosts.add(host);
    for (const host of scan.bareHosts) bareHosts.add(host);
    for (const url of scan.dynamicUrls) dynamicUrls.add(url);
    if (ownFiles.has(file)) {
      if (scan.shellsOut) shellsOut = true;
      for (const name of scan.configHostEnv) env.add(name);
      for (const command of scan.cliCommands) arrays.add(command);
    }
    for (const spec of scan.relativeImports) {
      const target = resolve(dirname(file), spec);
      if (
        !seen.has(target) &&
        target.startsWith(packageRoot) &&
        target.endsWith(".ts") &&
        !target.endsWith(".test.ts") &&
        existsSync(target)
      ) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  const commands = arrays.size > 0 ? sorted(arrays) : [UNREADABLE_CLI];
  return {
    hosts,
    bareHosts,
    signals: {
      env: sorted(env),
      cli: shellsOut ? commands : [],
      dynamicUrls: sorted(dynamicUrls),
    },
    files: [...seen],
  };
}

/** The signals each connector has now. For writing `covers` after reading a connector. */
export function connectorSignals(packageRoot: string): Record<string, ConnectorSignals> {
  const root = join(packageRoot, "connectors");
  return Object.fromEntries(
    readdirSync(root)
      .filter((dir) => statSync(join(root, dir)).isDirectory())
      .map((dir) => [dir, scanConnector(join(root, dir, "src"), resolve(packageRoot)).signals]),
  );
}
