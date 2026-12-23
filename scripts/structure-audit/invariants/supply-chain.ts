// D56 (Phase 12 Wave 4, invariant I70): the supply-chain evidence keeps its doors.
//   `supply-chain-sigstore`: `@sigstore/*` is imported in `sigstore/verify-attestation.ts` only.
//   `supply-chain-host`: the npm and PyPI hosts and GitHub's two storage accounts are written in
//       `supplychain/fetch.ts` only, and every request there refuses redirects.
//   `supply-chain-network`: nothing else in `supplychain/` reaches the network.
//   `supply-chain-writer`: the five tables are written in `supplychain/store.ts` only.
//   `supply-chain-erase`: both ways a connector's data goes away call the one erasure function.
//   `supply-chain-brief`: the brief (`agents/supply-chain.ts`, `agents/_lib/supply-chain-*.ts`) reads the index only.
//   `supply-chain-pack`: a role pack cannot set `[supply_chain]`.
// Stated bound: a text scan. What the checks decide at run time is what the I70 tests prove.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

const G = "packages/gateway/src/";
const SIGSTORE = `${G}sigstore/verify-attestation.ts`;
const FETCH = `${G}supplychain/fetch.ts`;
const STORE = `${G}supplychain/store.ts`;
const ERASERS = [`${G}commands/data-delete.ts`, `${G}index/item-store.ts`];
const PACK = `${G}config/pack-settable.ts`;

const SIGSTORE_IMPORT = /(?:from\s+|import\s*\(\s*|import\s+)["']@sigstore\//g;
const HOST =
  /["'`](?:https:\/\/(?:registry\.npmjs\.org|pypi\.org)|(?:https:\/\/)?(?:tmaproduction|dgpproduction)\.blob\.core\.windows\.net)/g;
const NETWORK =
  /\b(?:fetch|connectorFetch|fetchWithRetry)\s*\(|new\s+WebSocket\b|["'](?:node:)?(?:https?|http2|net|tls|dgram)["']/g;
const TABLE = "(?:supply_repo_state|sbom_artifact|sbom_component|sbom_change|package_evidence)";
const WRITE = new RegExp(
  String.raw`(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?|REPLACE\s+INTO)\s+(?:\\?["'\x60[])?${TABLE}\b`,
  "gi",
);
const BRIEF_IMPORT =
  /["'](?:\.\.\/)+(?:connectors|egress|chatops|federation|share|supplychain\/(?:fetch|sync|github-steps|registry-step))[/.][^"']*["']/g;

const isTest = (path: string): boolean =>
  /\.(?:test|test-helpers)\.ts$/.test(path) || path.includes("/testing/");
const isBrief = (path: string): boolean =>
  path === `${G}agents/supply-chain.ts` ||
  path === `${G}agents/_lib/render/supply-chain.ts` ||
  path.startsWith(`${G}agents/_lib/supply-chain-`);

function found(file: FileEntry, rule: string, pattern: RegExp): Violation[] {
  const code = stripComments(file.contents);
  return [...code.matchAll(pattern)].map((m) => ({
    rule,
    file: file.relPath,
    line: code.slice(0, m.index).split("\n").length,
    snippet: m[0],
  }));
}

function inFile(file: FileEntry): Violation[] {
  const path = file.relPath;
  const out: Violation[] = [];
  if (path !== SIGSTORE) out.push(...found(file, "supply-chain-sigstore", SIGSTORE_IMPORT));
  if (path !== FETCH) out.push(...found(file, "supply-chain-host", HOST));
  if (path !== STORE) out.push(...found(file, "supply-chain-writer", WRITE));
  if (isBrief(path) || (path.startsWith(`${G}supplychain/`) && path !== FETCH)) {
    out.push(...found(file, "supply-chain-network", NETWORK));
  }
  if (isBrief(path)) out.push(...found(file, "supply-chain-brief", BRIEF_IMPORT));
  if (path === PACK) out.push(...found(file, "supply-chain-pack", /supply_chain/g));
  return out;
}

function required(files: readonly FileEntry[]): Violation[] {
  const source = new Map(files.map((f) => [f.relPath, stripComments(f.contents)]));
  const missing = (rule: string, file: string, snippet: string): Violation => ({
    rule,
    file,
    line: 1,
    snippet,
  });
  const fetches = source.get(FETCH) ?? "";
  const requests = fetches.split("deps.fetch(").length - 1;
  // The option stands in the options of the request itself, not somewhere in the file.
  const manual = [...fetches.matchAll(/deps\.fetch\(\s*\w+,\s*\{[^{}]*redirect: "manual"/g)].length;
  const out: Violation[] = [];
  if (requests === 0 || requests !== manual) {
    out.push(missing("supply-chain-host", FETCH, 'a request without redirect: "manual"'));
  }
  for (const file of ERASERS) {
    if (!(source.get(file) ?? "").includes("eraseSupplyChainForService(")) {
      out.push(missing("supply-chain-erase", file, "eraseSupplyChainForService( is not called"));
    }
  }
  return out;
}

export function checkSupplyChain(files: readonly FileEntry[]): Violation[] {
  const scanned = files.filter((f) => f.relPath.startsWith(G) && !isTest(f.relPath));
  return [...scanned.flatMap(inFile), ...required(scanned)];
}
