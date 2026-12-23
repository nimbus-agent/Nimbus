/** The supply-chain sync over a real index and the recorded public data, with only the network faked. */
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SupplyChainConfig } from "../../config/supply-chain-toml.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../../connectors/connector-sync-test-helpers.ts";
import type { GithubHost } from "../../connectors/github-host.ts";
import type { SyncContext } from "../../sync/types.ts";
import { supplyChainStore } from "../store.ts";
import { createSupplyChainSyncable, type SupplyChainSyncable } from "../sync.ts";

const FIXTURES = join(import.meta.dir, "..", "..", "sigstore", "__fixtures__");
export const recorded = (name: string): Buffer => readFileSync(join(FIXTURES, name));
export const recordedJson = <T>(name: string): T => JSON.parse(recorded(name).toString()) as T;

export const TAG = "v2.105.0";
export const FILE_SHA256 = "79e7ab5db738c48777b696e374f8b428f0647debfb424f44d2f426370407fe2f";
export const REPORT_ID = "0b1c2d3e-0000-4000-8000-0123456789ab";
export const BUNDLE_URL = "https://tmaproduction.blob.core.windows.net/attestations/1.json.sn";
export const TOKEN = "stored-token";
export const NPM_PURL = "pkg:npm/%40sigstore/core@4.0.2";
export const PYPI_PURL = "pkg:pypi/sampleproject@4.0.0";

export type Answer = () => Response | Promise<Response>;
export type Answers = Record<string, Answer>;
export const reply =
  (body: unknown, status = 200, headers: Record<string, string> = {}): Answer =>
  () =>
    new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
export const sbomPackage = (name: string, purl: string, more: object = {}) => ({
  name,
  versionInfo: purl.slice(purl.lastIndexOf("@") + 1),
  licenseConcluded: "NOASSERTION",
  licenseDeclared: "MIT",
  externalRefs: [{ referenceType: "purl", referenceLocator: purl }],
  ...more,
});
export const change = (change_type: string, purl: string, more: object = {}) => ({
  change_type,
  manifest: "package.json",
  ecosystem: "npm",
  name: "x",
  version: "1.0.0",
  package_url: purl,
  license: "MIT",
  source_repository_url: null,
  scope: "runtime",
  vulnerabilities: [],
  ...more,
});

const API = "https://api.github.com/repos/cli/cli";
const attestations = `/attestations/sha256:${FILE_SHA256}?per_page=10&predicate_type=https%3A%2F%2Fslsa.dev%2Fprovenance%2Fv1`;
const SAMPLE = "https://pypi.org/integrity/sampleproject/4.0.0";

/** The addresses the sync asks, as names. */
export const URLS = {
  repo: API,
  latest: `${API}/releases/latest`,
  compare: `${API}/dependency-graph/compare/${TAG}...trunk`,
  generate: `${API}/dependency-graph/sbom/generate-report`,
  report: `${API}/dependency-graph/sbom/fetch-report/${REPORT_ID}`,
  attestations: `${API}${attestations}`,
  npm: "https://registry.npmjs.org/@sigstore%2fcore/4.0.2",
  npmAttestations: "https://registry.npmjs.org/-/npm/v1/attestations/@sigstore%2fcore@4.0.2",
  pypi: "https://pypi.org/pypi/sampleproject/4.0.0/json",
  pypiSource: `${SAMPLE}/sampleproject-4.0.0.tar.gz/provenance`,
  pypiWheel: `${SAMPLE}/sampleproject-4.0.0-py3-none-any.whl/provenance`,
} as const;

/** Everything goes well: one signed file, one npm and one PyPI package. */
export function goodAnswers(): Answers {
  return {
    [URLS.repo]: reply({ default_branch: "trunk", private: false }),
    [URLS.latest]: reply({
      tag_name: TAG,
      assets: [{ name: "gh.tar.gz", digest: `sha256:${FILE_SHA256}` }],
    }),
    [URLS.compare]: reply([
      change("added", NPM_PURL, { name: "@sigstore/core", version: "4.0.2" }),
    ]),
    [URLS.generate]: reply(
      { sbom_url: `${API}/dependency-graph/sbom/fetch-report/${REPORT_ID}` },
      201,
    ),
    [URLS.report]: reply({
      sbom: {
        packages: [
          sbomPackage("com.github.cli/cli", "pkg:github/cli/cli@trunk"),
          sbomPackage("npm:@sigstore/core", NPM_PURL, { licenseDeclared: "Apache-2.0" }),
          sbomPackage("pip:sampleproject", PYPI_PURL),
        ],
      },
    }),
    [URLS.attestations]: reply({ attestations: [{ bundle: null, bundle_url: BUNDLE_URL }] }),
    [BUNDLE_URL]: () => new Response(recorded("gh-cli-slsa.json.sz")),
    [URLS.npm]: reply(recordedJson("npm-core.version.json")),
    [URLS.npmAttestations]: reply(recordedJson("npm-core.attestations.json")),
    [URLS.pypi]: reply(recordedJson("pypi-sampleproject.version.json")),
    [URLS.pypiSource]: reply(recordedJson("pypi-sampleproject.provenance.json")),
    [URLS.pypiWheel]: reply({}, 404),
  };
}

export interface Harness {
  readonly db: Database;
  readonly calls: { readonly url: string; readonly init: RequestInit }[];
  readonly ledger: string[];
  readonly waits: number[];
  readonly answers: Answers;
  readonly options: {
    config: SupplyChainConfig;
    now: number;
    verifies: boolean;
    host: GithubHost;
    ledgerFails: boolean;
  };
  readonly syncable: SupplyChainSyncable;
  readonly ctx: SyncContext;
  sync(): Promise<unknown>;
  urls(): string[];
  rows<T = Record<string, unknown>>(sql: string): T[];
}

export function harness(config: Partial<SupplyChainConfig> = {}): Harness {
  const db = createMemoryIndexDb();
  const calls: Harness["calls"] = [];
  const ledger: string[] = [];
  const waits: number[] = [];
  const answers = goodAnswers();
  const options: Harness["options"] = {
    config: {
      repos: ["cli/cli"],
      registries: true,
      privatePackages: [],
      licenseRule: undefined,
      ...config,
    },
    now: Date.UTC(2026, 11, 23),
    verifies: true,
    host: "dotcom",
    ledgerFails: false,
  };
  const ctx = syncTestContext(db, createStubVault({ "github.pat": TOKEN }), "supply_chain");
  // The pacing is the limiter's own business; here it would only make each test wait a minute.
  ctx.rateLimiter.acquire = async () => {};
  const syncable = createSupplyChainSyncable({
    config: () => ({ kind: "ok", config: options.config }),
    openStore: (signal) => supplyChainStore(db, signal),
    appendEvidenceEgress: (destination) => {
      if (options.ledgerFails) throw new Error("the ledger is full");
      ledger.push(destination);
    },
    canVerifySignatures: () => options.verifies,
    githubHost: async () => options.host,
    now: () => options.now,
    wait: async (ms) => {
      waits.push(ms);
    },
    fetch: async (url, init) => {
      init.signal?.throwIfAborted();
      calls.push({ url, init });
      const answer = answers[url] ?? reply({ message: "Not Found" }, 404);
      return answer();
    },
  });
  return {
    db,
    calls,
    ledger,
    waits,
    answers,
    options,
    syncable,
    ctx,
    sync: () => syncable.sync(ctx, null),
    urls: () => calls.map((c) => c.url),
    rows: <T>(sql: string) => db.query(sql).all() as T[],
  };
}
