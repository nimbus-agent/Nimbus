#!/usr/bin/env bun
// audit:connector-hosts: every host a first-party connector's code names is either declared in its
// network list or recorded, with a reason, in connector-host-gaps.json. Where a sandbox enforces
// the list, an undeclared host is a connector that fails for its users.
//
// What it reads, from string and template literals, outside comments: a URL with any scheme, and a
// whole literal that is a dotted name ending in a known public TLD (`BARE_HOST`).
//
// What it can only flag, not read: a URL built at run time (a template host, or a bare `https://`
// literal that gets concatenated), an env var named `*_URL`, `*_HOST`, `*_BASE` or `*_SITE`, and a
// CLI command. Each is a signal, and a `handRead` record names the signals a person read. A signal
// the record does not name, or a named one the scan no longer sees, fails until it is read again.
//
// What it still cannot see, so a clean run says nothing about these:
// - a host with a TLD outside the list, or a dotless name
// - a host inside a longer string that is not a URL, or split across literals with no scheme
// - a bare scheme compared against (`startsWith`) or held in an array, both treated as not building
//   a URL, so `["https://", host].join("")` passes
// - a scheme held in a variable, so `${proto}://${host}` passes
// - a `replace` call whose argument is a bare scheme (`x.replace("{s}", "https://")`), which is
//   exempt as not building a URL
// - an env var holding a host under any other name
// - a CLI command built from variables, beyond the first words of an array literal
// - a shell-out or an env signal outside a connector's own files: those come from its own files only
// - a host a third-party package chooses, or a server redirect
// - whether a spawn site grants a stored URL: lazy-mesh/phase3-config.test.ts covers that

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { FIRST_PARTY_MANIFESTS } from "../../packages/gateway/src/connectors/lazy-mesh/first-party-manifests.ts";
import { auditConnectorHosts } from "./check-connector-hosts/audit.ts";
import { parseGapsFile } from "./check-connector-hosts/gaps-file.ts";
import { REPO_ROOT } from "./lib.ts";

export {
  type AuditInput,
  type AuditResult,
  auditConnectorHosts,
} from "./check-connector-hosts/audit.ts";
export { connectorSignals } from "./check-connector-hosts/connector-scan.ts";
export { findUndeclaredHosts } from "./check-connector-hosts/declared-hosts.ts";
export {
  type ConnectorHostGaps,
  type ConnectorSignals,
  type HandRead,
  type KnownUnreachable,
  type LiteralGap,
  type LiteralGapKind,
  parseGapsFile,
  type UnreachableKind,
} from "./check-connector-hosts/gaps-file.ts";
export { type SourceScan, scanSource } from "./check-connector-hosts/source-scan.ts";

const CONNECTORS_PACKAGE = "@nimbus-dev/connectors";
const GAPS_FILE = join(import.meta.dir, "connector-host-gaps.json");

/** Through the module resolver from the gateway: where the package lands differs between layouts. */
function resolveConnectorsPackage(): string {
  const manifestPath = Bun.resolveSync(
    `${CONNECTORS_PACKAGE}/package.json`,
    join(REPO_ROOT, "packages", "gateway"),
  );
  return dirname(manifestPath);
}

function main(): number {
  const manifests = Object.fromEntries(
    Object.entries(FIRST_PARTY_MANIFESTS).map(([k, m]) => [k, m.permissions.network]),
  );
  const result = auditConnectorHosts({
    packageRoot: resolveConnectorsPackage(),
    repoRoot: REPO_ROOT,
    manifests,
    gaps: parseGapsFile(readFileSync(GAPS_FILE, "utf8")),
  });
  if (result.problems.length > 0) {
    console.error(`audit:connector-hosts: ${String(result.problems.length)} problem(s):`);
    for (const problem of result.problems) console.error(`  ${problem}`);
    return 1;
  }
  console.log(
    `audit:connector-hosts: OK, ${String(result.connectorsScanned)} connectors, ${String(result.filesScanned)} files`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
